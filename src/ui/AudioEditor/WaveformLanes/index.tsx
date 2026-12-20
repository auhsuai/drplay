import { useEffect, useRef, useState } from "react";
import type { Edl } from "../../../audioEditor/edl";
import {
  zoomFramesPerPixelByFactor,
  type Frame,
  type FrameTimelineView,
} from "../../../audioEditor/timeline";
import { choosePeakLevel } from "../../../audioEditor/waveform";
import { AUDIO_EDITOR_COLORS } from "../../../audioEditor/theme";
import { decodePeaks } from "../../../audioEditor/peaks";
import {
  base64ToBytes,
  bytesToFloat32,
  pcmWindow,
  peaksRange,
  setViewPins,
} from "../../../audioEditor/native";
import type { EditTransform } from "../../../audioEditor/editing";
import { captureError } from "../../../utils/errorLog";
import {
  drawClipLayer,
  drawPlayheadLayer,
  drawWaveformLayer,
  STRETCH_BADGE_FONT,
  type CachedPcm,
  type CachedPeaks,
  type SourceRuntimeInfo,
  type WaveformCaches,
} from "../waveformDrawing";
import { visibleClipSourceRange, type WaveformSelection } from "./laneGeometry";
import { useStretchBadgeEdit } from "./useStretchBadgeEdit";
import { useWaveformDrag } from "./useWaveformDrag";

export type { WaveformSelection } from "./laneGeometry";

export interface WaveformLanesProps {
  edl: Edl;
  view: FrameTimelineView;
  trackHeight: number;
  selection: WaveformSelection | null;
  sources: Record<string, SourceRuntimeInfo>;
  waveformVersion: number;
  splitToolActive: boolean;
  getPlayheadFrame: () => Frame;
  onViewChange: (view: FrameTimelineView) => void;
  onSelectionChange: (selection: WaveformSelection | null) => void;
  onSeek: (frame: Frame) => void;
  onSelectTrack: (trackId: string) => void;
  onSelectClips: (clipIds: string[], trackId?: string) => void;
  onApplyEdit: (label: string, transform: EditTransform) => void;
}

const MAX_CACHED_PEAK_RANGES = 12;

export function WaveformLanes({
  edl,
  view,
  trackHeight,
  selection,
  sources,
  waveformVersion,
  splitToolActive,
  getPlayheadFrame,
  onViewChange,
  onSelectionChange,
  onSeek,
  onSelectTrack,
  onSelectClips,
  onApplyEdit,
}: WaveformLanesProps) {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const waveformCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const clipCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const playheadCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [size, setSize] = useState({ width: 900, height: 300 });
  const [renderTick, setRenderTick] = useState(0);
  const cachesRef = useRef<WaveformCaches>({
    peaks: new Map(),
    pcm: new Map(),
  });
  const viewRef = useRef(view);
  const sourceIdsRef = useRef<string[]>([]);
  useEffect(() => {
    sourceIdsRef.current = Object.keys(sources);
  }, [sources]);
  // Release view pins when this canvas unmounts/leaves the editor.
  useEffect(() => {
    return () => {
      for (const sourceId of sourceIdsRef.current) {
        void setViewPins(sourceId, []).catch(() => undefined);
      }
    };
  }, []);
  useEffect(() => {
    viewRef.current = view;
  }, [view]);

  const measureBadgeText = (text: string): number => {
    const ctx = clipCanvasRef.current?.getContext("2d");
    if (!ctx) return text.length * 5.5;
    ctx.save();
    ctx.font = STRETCH_BADGE_FONT;
    const width = ctx.measureText(text).width;
    ctx.restore();
    return width;
  };

  const badge = useStretchBadgeEdit({ edl, onApplyEdit });
  const {
    badgeEdit,
    badgeInputRef,
    updateBadgeValue,
    commitBadgeEdit,
    cancelBadgeEdit,
    handleBadgeBlur,
  } = badge;
  const {
    snapFrame,
    snapFrameRef,
    getPlayheadRef,
    previewEdl,
    cursor,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
    handlePointerLeave,
    handleDoubleClick,
    handleContextMenu,
  } = useWaveformDrag({
    edl,
    view,
    trackHeight,
    splitToolActive,
    selection,
    getPlayheadFrame,
    measureBadgeText,
    onSelectionChange,
    onSeek,
    onSelectTrack,
    onSelectClips,
    onApplyEdit,
    badge,
  });

  const displayEdl = previewEdl ?? edl;
  const lanesHeight = Math.max(size.height, edl.tracks.length * trackHeight);

  useEffect(() => {
    const element = wrapperRef.current;
    if (!element) return;
    const update = () => {
      const rect = element.getBoundingClientRect();
      setSize((prev) => {
        const width = Math.max(1, Math.round(rect.width));
        const height = Math.max(1, Math.round(rect.height));
        if (prev.width === width && prev.height === height) return prev;
        return { width, height };
      });
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, []);

  // Pin the decoded 1-second chunks for the visible waveform range so the
  // PCM memory/disk caches cannot evict them while drawn.
  useEffect(() => {
    const pinsBySource = new Map<string, Set<number>>();
    for (const sourceId of Object.keys(sources)) {
      pinsBySource.set(sourceId, new Set());
    }
    for (const clip of edl.clips) {
      const sourceId = clip.sourceId;
      if (sourceId === undefined) continue;
      const srcInfo = sources[sourceId];
      if (!srcInfo || srcInfo.sampleRate <= 0) continue;
      const range = visibleClipSourceRange(
        clip,
        view,
        edl,
        srcInfo,
        Math.max(1, size.width),
        0,
      );
      if (!range || range.end <= range.start) continue;
      const set = pinsBySource.get(sourceId) ?? new Set<number>();
      const firstChunk = Math.floor(range.start / srcInfo.sampleRate);
      const lastChunk = Math.floor(
        Math.max(range.start, range.end - 1) / srcInfo.sampleRate,
      );
      for (let idx = firstChunk; idx <= lastChunk; idx++) set.add(idx);
      pinsBySource.set(sourceId, set);
    }
    for (const [sourceId, set] of pinsBySource) {
      const chunks = [...set].sort((a, b) => a - b);
      void setViewPins(sourceId, chunks).catch((err: unknown) => {
        void captureError({
          level: "warn",
          source: "audioEditorCache",
          message: `view-pin-failed: ${err instanceof Error ? err.message : "unknown"}`,
        });
      });
    }
  }, [edl, view, size.width, sources, waveformVersion]);

  // Fetch peaks / PCM for visible real clips.
  useEffect(() => {
    let cancelled = false;
    const caches = cachesRef.current;
    const pad = 64;
    const jobs: Array<Promise<void>> = [];
    let changed = false;

    const addPeakCache = (key: string, value: CachedPeaks) => {
      caches.peaks.set(key, value);
      while (caches.peaks.size > MAX_CACHED_PEAK_RANGES) {
        const first = caches.peaks.keys().next().value;
        if (first === undefined) break;
        caches.peaks.delete(first);
      }
    };

    for (const clip of edl.clips) {
      const sourceId = clip.sourceId;
      if (sourceId === undefined) continue;
      const srcInfo = sources[sourceId];
      if (!srcInfo || srcInfo.sampleRate <= 0 || srcInfo.durationFrames <= 0) {
        continue;
      }
      const range = visibleClipSourceRange(
        clip,
        view,
        edl,
        srcInfo,
        size.width,
        pad,
      );
      if (!range || range.end <= range.start) continue;
      const stretch = clip.stretch && clip.stretch > 0 ? clip.stretch : 1;
      const framesPerPixelSource =
        (view.framesPerPixel * srcInfo.sampleRate) / edl.sampleRate / stretch;
      const level = choosePeakLevel(framesPerPixelSource);
      if (level !== null) {
        const alignedStart = Math.floor(range.start / level) * level;
        const alignedEnd = Math.ceil(range.end / level) * level;
        const levelKey = String(level);
        const key = `${sourceId}:${levelKey}:${String(alignedStart)}:${String(alignedEnd)}`;
        let covered = false;
        for (const [existingKey, cached] of caches.peaks) {
          if (!existingKey.startsWith(`${sourceId}:${levelKey}:`)) continue;
          const cachedEnd = cached.startBucket + cached.bucketCount;
          const startBucket = alignedStart / level;
          const endBucket = alignedEnd / level;
          if (cached.startBucket <= startBucket && cachedEnd >= endBucket) {
            covered = true;
            break;
          }
        }
        if (covered) continue;
        jobs.push(
          peaksRange(sourceId, level, alignedStart, alignedEnd)
            .then((response) => {
              if (cancelled) return;
              const bytes = base64ToBytes(response.dataBase64);
              const buffer = bytes.buffer.slice(
                bytes.byteOffset,
                bytes.byteOffset + bytes.byteLength,
              );
              const peaks = decodePeaks(buffer);
              addPeakCache(key, {
                levelFrames: response.levelFrames,
                startBucket: Math.floor(
                  response.startFrame / response.levelFrames,
                ),
                bucketCount: peaks.bucketCount,
                channels: peaks.channels,
                ready: response.ready,
              });
              changed = true;
            })
            .catch((err: unknown) => {
              void captureError({
                level: "warn",
                source: "audioEditorWaveform",
                message: `peaks-range-failed: ${err instanceof Error ? err.message : "unknown"}`,
              });
            }),
        );
      } else {
        const pcmStart = range.start;
        const pcmEnd = Math.min(range.end, pcmStart + 300_000);
        if (pcmEnd <= pcmStart) continue;
        const key = `${sourceId}:pcm:${String(pcmStart)}:${String(pcmEnd)}`;
        if (caches.pcm.has(key)) continue;
        jobs.push(
          pcmWindow(sourceId, pcmStart, pcmEnd)
            .then((response) => {
              if (cancelled) return;
              const bytes = base64ToBytes(response.dataBase64);
              const data = bytesToFloat32(bytes);
              const channels: Float32Array[] = [];
              const frames = response.frames;
              for (let ch = 0; ch < response.channels; ch++) {
                channels.push(data.slice(ch * frames, (ch + 1) * frames));
              }
              const pcm: CachedPcm = {
                startFrame: response.startFrame,
                frames,
                channels,
              };
              for (const existingKey of [...caches.pcm.keys()]) {
                if (existingKey.startsWith(`${sourceId}:pcm:`)) {
                  caches.pcm.delete(existingKey);
                }
              }
              caches.pcm.set(key, pcm);
              changed = true;
            })
            .catch((err: unknown) => {
              void captureError({
                level: "warn",
                source: "audioEditorWaveform",
                message: `pcm-window-failed: ${err instanceof Error ? err.message : "unknown"}`,
              });
            }),
        );
      }
    }

    if (jobs.length > 0) {
      void Promise.allSettled(jobs).then(() => {
        if (!cancelled && changed) setRenderTick((t) => t + 1);
      });
    }
    return () => {
      cancelled = true;
    };
  }, [
    edl,
    view,
    size.width,
    size.height,
    sources,
    waveformVersion,
    renderTick,
  ]);

  // Draw waveform + clip layers (never in the RAF playhead loop).
  useEffect(() => {
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const setupCanvas = (canvas: HTMLCanvasElement | null) => {
      if (!canvas) return null;
      const pixelWidth = Math.max(1, Math.round(size.width * dpr));
      const pixelHeight = Math.max(1, Math.round(lanesHeight * dpr));
      if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
      if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      return ctx;
    };
    const waveformCtx = setupCanvas(waveformCanvasRef.current);
    if (waveformCtx) {
      drawWaveformLayer({
        ctx: waveformCtx,
        width: size.width,
        height: lanesHeight,
        edl: displayEdl,
        view,
        trackHeight,
        lanesTop: 0,
        sources,
        caches: cachesRef.current,
        selection,
      });
    }
    const clipCtx = setupCanvas(clipCanvasRef.current);
    if (clipCtx) {
      drawClipLayer({
        ctx: clipCtx,
        width: size.width,
        height: lanesHeight,
        edl: displayEdl,
        view,
        trackHeight,
        lanesTop: 0,
        selection,
      });
    }
  }, [
    displayEdl,
    view,
    trackHeight,
    lanesHeight,
    size.width,
    sources,
    selection,
    renderTick,
    waveformVersion,
  ]);

  // Playhead + snap guide layer: ~60 fps RAF redraw of the overlay canvas only.
  useEffect(() => {
    const canvas = playheadCanvasRef.current;
    if (!canvas) return;
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const pixelWidth = Math.max(1, Math.round(size.width * dpr));
    const pixelHeight = Math.max(1, Math.round(lanesHeight * dpr));
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
    let raf = 0;
    let lastX = Number.NaN;
    let lastSnap: string | null = null;
    const tick = () => {
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        const playheadFrame = getPlayheadRef.current();
        const currentView = viewRef.current;
        const x =
          (Number(playheadFrame - currentView.viewStartFrame) + 0) /
          currentView.framesPerPixel;
        const snap = snapFrameRef.current;
        const snapKey = snap === null ? null : String(snap);
        if (
          !Number.isFinite(lastX) ||
          Math.abs(x - lastX) > 0.05 ||
          snapKey !== lastSnap
        ) {
          lastX = x;
          lastSnap = snapKey;
          drawPlayheadLayer(
            ctx,
            size.width,
            lanesHeight,
            currentView,
            playheadFrame,
            snap,
          );
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
    };
  }, [size.width, lanesHeight, snapFrameRef, getPlayheadRef]);

  // Wheel: Ctrl+wheel zooms anchored under the cursor; horizontal scroll otherwise.
  useEffect(() => {
    const element = wrapperRef.current;
    if (!element) return;
    const handler = (event: WheelEvent) => {
      const rect = element.getBoundingClientRect();
      const cursorX = event.clientX - rect.left;
      if (event.ctrlKey) {
        event.preventDefault();
        const factor = event.deltaY < 0 ? 1.15 : 0.85;
        onViewChange(
          zoomFramesPerPixelByFactor(
            viewRef.current,
            edl.sampleRate,
            factor,
            cursorX,
          ),
        );
        return;
      }
      const delta = event.shiftKey ? event.deltaY : event.deltaX;
      if (Math.abs(delta) > 0) {
        event.preventDefault();
        const current = viewRef.current;
        const nextStart =
          Number(current.viewStartFrame) +
          Math.round(delta * current.framesPerPixel);
        onViewChange({
          framesPerPixel: current.framesPerPixel,
          viewStartFrame: BigInt(Math.max(0, nextStart)),
        });
      }
    };
    element.addEventListener("wheel", handler, { passive: false });
    return () => {
      element.removeEventListener("wheel", handler);
    };
  }, [edl.sampleRate, onViewChange]);

  return (
    <div
      ref={wrapperRef}
      data-testid="editor-lanes"
      data-selected-clips={edl.selectedClipIds.join(",")}
      data-snap-frame={snapFrame !== null ? String(snapFrame) : ""}
      data-split-tool={String(splitToolActive)}
      className="relative h-full w-full min-h-0 overflow-hidden select-none"
      style={{
        background: AUDIO_EDITOR_COLORS.waveformBackground,
        touchAction: "none",
        cursor,
      }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      onContextMenu={handleContextMenu}
      onPointerLeave={handlePointerLeave}
      onDoubleClick={handleDoubleClick}
    >
      <canvas
        ref={waveformCanvasRef}
        data-testid="editor-waveform-layer"
        className="absolute left-0 top-0 pointer-events-none"
        style={{ width: size.width, height: lanesHeight }}
        aria-hidden="true"
      />
      <canvas
        ref={clipCanvasRef}
        data-testid="editor-clip-layer"
        className="absolute left-0 top-0 pointer-events-none"
        style={{ width: size.width, height: lanesHeight }}
        aria-hidden="true"
      />
      {/* Snap guide is drawn on the playhead canvas layer; keep a stable
          non-visual hook for layout tests. */}
      <span
        data-testid="editor-snap-guide"
        data-frame={snapFrame !== null ? String(snapFrame) : ""}
        hidden
      />
      <canvas
        ref={playheadCanvasRef}
        data-testid="editor-playhead"
        className="absolute left-0 top-0 pointer-events-none"
        style={{ width: size.width, height: lanesHeight }}
        aria-hidden="true"
      />
      {badgeEdit ? (
        <input
          ref={badgeInputRef}
          aria-label="Stretch percent"
          type="number"
          min={1}
          step={0.001}
          value={badgeEdit.value}
          onChange={(event) => {
            updateBadgeValue(event.target.value);
          }}
          onPointerDown={(event) => {
            event.stopPropagation();
          }}
          onDoubleClick={(event) => {
            event.stopPropagation();
          }}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === "Enter") {
              event.preventDefault();
              commitBadgeEdit();
            } else if (event.key === "Escape") {
              event.preventDefault();
              cancelBadgeEdit();
            }
          }}
          onBlur={() => {
            handleBadgeBlur();
          }}
          className="absolute z-10 rounded-md px-1.5 text-[11px] tabular-nums outline-none"
          style={{
            left: Math.max(0, badgeEdit.left - 4),
            top: Math.max(0, badgeEdit.top - 4),
            width: Math.max(56, badgeEdit.width + 8),
            height: 20,
            background: AUDIO_EDITOR_COLORS.panelBackground,
            color: AUDIO_EDITOR_COLORS.textPrimary,
            border: `1px solid ${AUDIO_EDITOR_COLORS.focusBorder}`,
          }}
        />
      ) : null}
    </div>
  );
}
