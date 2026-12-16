import { useEffect, useRef, useState } from "react";
import type { Clip, Edl } from "../../audioEditor/edl";
import {
  pixelToFrameInView,
  zoomFramesPerPixelByFactor,
  type Frame,
  type FrameTimelineView,
} from "../../audioEditor/timeline";
import {
  choosePeakLevel,
  sourceFrameForTimelineFrame,
} from "../../audioEditor/waveform";
import { AUDIO_EDITOR_COLORS } from "../../audioEditor/theme";
import { decodePeaks } from "../../audioEditor/peaks";
import {
  base64ToBytes,
  bytesToFloat32,
  pcmWindow,
  peaksRange,
  setViewPins,
} from "../../audioEditor/native";
import { captureError } from "../../utils/errorLog";
import {
  drawClipLayer,
  drawPlayheadLayer,
  drawWaveformLayer,
  type CachedPcm,
  type CachedPeaks,
  type SourceRuntimeInfo,
  type WaveformCaches,
} from "./waveformDrawing";

export interface WaveformLanesProps {
  edl: Edl;
  view: FrameTimelineView;
  trackHeight: number;
  selection: { startFrame: Frame; endFrame: Frame } | null;
  sources: Record<string, SourceRuntimeInfo>;
  waveformVersion: number;
  snapFrame: Frame | null;
  getPlayheadFrame: () => Frame;
  onViewChange: (view: FrameTimelineView) => void;
  onSelectionChange: (
    selection: { startFrame: Frame; endFrame: Frame } | null,
  ) => void;
  onSeek: (frame: Frame) => void;
  onSelectTrack: (trackId: string) => void;
}

const MAX_CACHED_PEAK_RANGES = 12;

function visibleClipSourceRange(
  clip: Clip,
  view: FrameTimelineView,
  edl: Edl,
  source: SourceRuntimeInfo,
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

export function WaveformLanes({
  edl,
  view,
  trackHeight,
  selection,
  sources,
  waveformVersion,
  snapFrame,
  getPlayheadFrame,
  onViewChange,
  onSelectionChange,
  onSeek,
  onSelectTrack,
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
  const getPlayheadRef = useRef(getPlayheadFrame);
  const snapFrameRef = useRef(snapFrame);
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
  useEffect(() => {
    getPlayheadRef.current = getPlayheadFrame;
  }, [getPlayheadFrame]);
  useEffect(() => {
    snapFrameRef.current = snapFrame;
  }, [snapFrame]);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startFrame: Frame;
    moved: boolean;
  } | null>(null);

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
        edl,
        view,
        trackHeight,
        lanesTop: 0,
        sources,
        caches: cachesRef.current,
      });
    }
    const clipCtx = setupCanvas(clipCanvasRef.current);
    if (clipCtx) {
      drawClipLayer({
        ctx: clipCtx,
        width: size.width,
        height: lanesHeight,
        edl,
        view,
        trackHeight,
        lanesTop: 0,
        selection,
      });
    }
  }, [
    edl,
    view,
    trackHeight,
    lanesHeight,
    size.width,
    sources,
    selection,
    renderTick,
    waveformVersion,
  ]);

  // Playhead layer: ~60 fps RAF redraw of the overlay canvas only.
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
    const tick = () => {
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        const playheadFrame = getPlayheadRef.current();
        const currentView = viewRef.current;
        const x =
          (Number(playheadFrame - currentView.viewStartFrame) + 0) /
          currentView.framesPerPixel;
        if (!Number.isFinite(lastX) || Math.abs(x - lastX) > 0.05) {
          lastX = x;
          drawPlayheadLayer(
            ctx,
            size.width,
            lanesHeight,
            currentView,
            playheadFrame,
            snapFrameRef.current,
          );
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
    };
  }, [size.width, lanesHeight]);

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

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const frame = pixelToFrameInView(x, view);
    const trackIndex = Math.min(
      edl.tracks.length - 1,
      Math.max(0, Math.floor(y / trackHeight)),
    );
    const track = edl.tracks[trackIndex];
    if (track) onSelectTrack(track.id);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: x,
      startFrame: frame,
      moved: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    if (!drag.moved && Math.abs(x - drag.startX) > 3) {
      drag.moved = true;
    }
    if (drag.moved) {
      const frame = pixelToFrameInView(x, view);
      onSelectionChange({
        startFrame: frame < drag.startFrame ? frame : drag.startFrame,
        endFrame: frame < drag.startFrame ? drag.startFrame : frame,
      });
    }
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    event.currentTarget.releasePointerCapture(drag.pointerId);
    if (!drag.moved) {
      onSeek(drag.startFrame);
    }
  };

  return (
    <div
      ref={wrapperRef}
      data-testid="editor-lanes"
      className="relative h-full w-full min-h-0 overflow-hidden select-none"
      style={{
        background: AUDIO_EDITOR_COLORS.waveformBackground,
        touchAction: "none",
      }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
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
      <span data-testid="editor-snap-guide" hidden />
      <canvas
        ref={playheadCanvasRef}
        data-testid="editor-playhead"
        className="absolute left-0 top-0 pointer-events-none"
        style={{ width: size.width, height: lanesHeight }}
        aria-hidden="true"
      />
    </div>
  );
}
