import { useEffect, useRef, useState } from "react";
import type { Clip, Edl } from "../../../audioEditor/edl";
import {
  pixelToFrameInView,
  zoomFramesPerPixelByFactor,
  type Frame,
  type FrameTimelineView,
} from "../../../audioEditor/timeline";
import {
  choosePeakLevel,
  sourceFrameForTimelineFrame,
} from "../../../audioEditor/waveform";
import { AUDIO_EDITOR_COLORS } from "../../../audioEditor/theme";
import { decodePeaks } from "../../../audioEditor/peaks";
import {
  base64ToBytes,
  bytesToFloat32,
  pcmWindow,
  peaksRange,
  setViewPins,
} from "../../../audioEditor/native";
import {
  collectSnapCandidates,
  snapFrameInView,
} from "../../../audioEditor/snap";
import {
  clipSpeedPercent,
  formatSpeedPercentValue,
  moveClip,
  selectClipRange,
  setClipSpeedPercent,
  splitClipAtFrame,
  stretchClipEdge,
  toggleClipSelection,
  trimClipEdge,
  type EditTransform,
} from "../../../audioEditor/editing";
import { captureError } from "../../../utils/errorLog";
import {
  drawClipLayer,
  drawPlayheadLayer,
  drawWaveformLayer,
  hitTestClipAt,
  STRETCH_BADGE_FONT,
  stretchBadgeBoundsForClip,
  type CachedPcm,
  type CachedPeaks,
  type SourceRuntimeInfo,
  type StretchBadgeBounds,
  type WaveformCaches,
} from "../waveformDrawing";

export interface WaveformSelection {
  startFrame: Frame;
  endFrame: Frame;
  trackIds: string[];
}

function isFrameInsideSelection(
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
const MOVE_DRAG_THRESHOLD_PX = 3;

type DragKind =
  | "select"
  | "move"
  | "trim-left"
  | "trim-right"
  | "stretch-left"
  | "stretch-right";

interface DragState {
  kind: DragKind;
  pointerId: number;
  startX: number;
  startY: number;
  startFrameRaw: Frame;
  startTrackIndex: number;
  currentTrackIndex: number;
  moved: boolean;
  baseEdl: Edl;
  clipId: string | null;
  previewEdl: Edl | null;
}

interface StretchBadgeHit {
  clip: Clip;
  bounds: StretchBadgeBounds;
}

function stretchBadgeHitAt(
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
  const [previewEdl, setPreviewEdl] = useState<Edl | null>(null);
  const [snapFrame, setSnapFrame] = useState<Frame | null>(null);
  const [cursor, setCursor] = useState<string>("default");
  const [badgeEdit, setBadgeEdit] = useState<{
    clipId: string;
    value: string;
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);
  const badgeInputRef = useRef<HTMLInputElement | null>(null);
  const badgeCancelRef = useRef(false);
  const badgeOpenRef = useRef(false);
  const cachesRef = useRef<WaveformCaches>({
    peaks: new Map(),
    pcm: new Map(),
  });
  const viewRef = useRef(view);
  const getPlayheadRef = useRef(getPlayheadFrame);
  const snapFrameRef = useRef<Frame | null>(null);
  const sourceIdsRef = useRef<string[]>([]);
  const dragRef = useRef<DragState | null>(null);
  const selectionRef = useRef(selection);
  useEffect(() => {
    selectionRef.current = selection;
  }, [selection]);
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

  const setSnapGuide = (frame: Frame | null): void => {
    if (snapFrameRef.current === frame) return;
    snapFrameRef.current = frame;
    setSnapFrame(frame);
  };

  const displayEdl = previewEdl ?? edl;
  const lanesHeight = Math.max(size.height, edl.tracks.length * trackHeight);

  const measureBadgeText = (text: string): number => {
    const ctx = clipCanvasRef.current?.getContext("2d");
    if (!ctx) return text.length * 5.5;
    ctx.save();
    ctx.font = STRETCH_BADGE_FONT;
    const width = ctx.measureText(text).width;
    ctx.restore();
    return width;
  };

  const badgeEditClipId = badgeEdit?.clipId ?? null;

  useEffect(() => {
    if (badgeEditClipId !== null) {
      badgeInputRef.current?.focus();
      badgeInputRef.current?.select();
    }
  }, [badgeEditClipId]);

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

  const snapCandidatesWithoutClip = (
    baseEdl: Edl,
    excludeClipId: string | null,
  ): Frame[] => {
    const snapEdl =
      excludeClipId === null
        ? baseEdl
        : {
            ...baseEdl,
            clips: baseEdl.clips.filter((clip) => clip.id !== excludeClipId),
          };
    return collectSnapCandidates(
      snapEdl,
      getPlayheadRef.current(),
      selectionRef.current,
    );
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const frame = pixelToFrameInView(x, view);
    const rawTrackIndex = Math.floor(y / trackHeight);
    const trackIndexValid =
      rawTrackIndex >= 0 && rawTrackIndex < edl.tracks.length;
    const track = trackIndexValid ? edl.tracks[rawTrackIndex] : undefined;
    if (track) onSelectTrack(track.id);

    const badgeClipHit = splitToolActive
      ? null
      : stretchBadgeHitAt(edl, view, trackHeight, 0, x, y, measureBadgeText);
    if (badgeClipHit) {
      // Keep the browser's mousedown default from stealing focus from the
      // input that appears in this same gesture (would trigger blur/commit).
      event.preventDefault();
      badgeCancelRef.current = false;
      badgeOpenRef.current = true;
      onSelectClips([badgeClipHit.clip.id], badgeClipHit.clip.trackId);
      setBadgeEdit({
        clipId: badgeClipHit.clip.id,
        value: formatSpeedPercentValue(clipSpeedPercent(badgeClipHit.clip)),
        left: badgeClipHit.bounds.left,
        top: badgeClipHit.bounds.top,
        width: badgeClipHit.bounds.width,
        height: badgeClipHit.bounds.height,
      });
      return;
    }

    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture unavailable in synthetic/jsdom events.
    }

    if (splitToolActive) {
      if (!track) return;
      const hit = hitTestClipAt(
        edl,
        view,
        trackHeight,
        0,
        x,
        y,
        edl.selectedClipIds,
      );
      if (!hit) return;
      const clip = hit.clip;
      const clipEnd = clip.startFrame + clip.durationFrames;
      if (frame > clip.startFrame && frame < clipEnd) {
        const clipId = clip.id;
        const cutFrame = frame;
        onApplyEdit("Split clip", (state) =>
          splitClipAtFrame(state, clipId, cutFrame),
        );
      }
      return;
    }

    const hit = hitTestClipAt(
      edl,
      view,
      trackHeight,
      0,
      x,
      y,
      edl.selectedClipIds,
    );
    if (hit) {
      const clip = hit.clip;
      if (event.shiftKey) {
        const existingOnTrack = edl.selectedClipIds.filter((id) => {
          const selected = edl.clips.find((c) => c.id === id);
          return selected?.trackId === clip.trackId;
        });
        const anchorId =
          existingOnTrack.length > 0
            ? (existingOnTrack[existingOnTrack.length - 1] ?? clip.id)
            : clip.id;
        const ids = selectClipRange(
          edl,
          clip.trackId,
          anchorId,
          clip.id,
          edl.selectedClipIds,
        );
        onSelectClips(ids, clip.trackId);
        return;
      }
      if (event.ctrlKey || event.metaKey) {
        const toggled = toggleClipSelection(edl, clip.id);
        onSelectClips(
          toggled.selectedClipIds,
          toggled.selectedTrackId ?? undefined,
        );
        return;
      }
      if (
        hit.region === "trim-left" ||
        hit.region === "trim-right" ||
        hit.region === "stretch-left" ||
        hit.region === "stretch-right"
      ) {
        dragRef.current = {
          kind: hit.region,
          pointerId: event.pointerId,
          startX: x,
          startY: y,
          startFrameRaw: frame,
          startTrackIndex: rawTrackIndex,
          currentTrackIndex: rawTrackIndex,
          moved: false,
          baseEdl: edl,
          clipId: clip.id,
          previewEdl: null,
        };
        return;
      }
      if (hit.region === "header") {
        onSelectClips([clip.id], clip.trackId);
        dragRef.current = {
          kind: "move",
          pointerId: event.pointerId,
          startX: x,
          startY: y,
          startFrameRaw: frame,
          startTrackIndex: rawTrackIndex,
          currentTrackIndex: rawTrackIndex,
          moved: false,
          baseEdl: edl,
          clipId: clip.id,
          previewEdl: null,
        };
        return;
      }
      // Body: drag creates a time-range selection.
    }
    if (
      selectionRef.current !== null &&
      !isFrameInsideSelection(selectionRef.current, frame, track?.id)
    ) {
      selectionRef.current = null;
      onSelectionChange(null);
    }
    if (edl.selectedClipIds.length > 0) onSelectClips([]);
    if (edl.tracks.length === 0) return;
    const selectTrackIndex = Math.min(
      edl.tracks.length - 1,
      Math.max(0, rawTrackIndex),
    );
    dragRef.current = {
      kind: "select",
      pointerId: event.pointerId,
      startX: x,
      startY: y,
      startFrameRaw: frame,
      startTrackIndex: selectTrackIndex,
      currentTrackIndex: selectTrackIndex,
      moved: false,
      baseEdl: edl,
      clipId: null,
      previewEdl: null,
    };
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    if (!drag) {
      if (splitToolActive) {
        setCursor("crosshair");
        const candidates = snapCandidatesWithoutClip(edl, null);
        const target = pixelToFrameInView(Math.max(0, x), view);
        setSnapGuide(snapFrameInView(target, candidates, view.framesPerPixel));
        return;
      }
      const hit = hitTestClipAt(
        edl,
        view,
        trackHeight,
        0,
        x,
        y,
        edl.selectedClipIds,
      );
      if (hit) {
        if (
          hit.region === "trim-left" ||
          hit.region === "trim-right" ||
          hit.region === "stretch-left" ||
          hit.region === "stretch-right"
        ) {
          setCursor("ew-resize");
        } else if (hit.region === "header") {
          setCursor("grab");
        } else {
          setCursor("text");
        }
      } else {
        setCursor("default");
      }
      const candidates = snapCandidatesWithoutClip(edl, null);
      const target = pixelToFrameInView(Math.max(0, x), view);
      setSnapGuide(snapFrameInView(target, candidates, view.framesPerPixel));
      return;
    }
    if (event.pointerId !== drag.pointerId) return;
    if (
      !drag.moved &&
      (Math.abs(x - drag.startX) > MOVE_DRAG_THRESHOLD_PX ||
        Math.abs(y - drag.startY) > MOVE_DRAG_THRESHOLD_PX)
    ) {
      drag.moved = true;
    }
    if (!drag.moved) return;

    if (drag.kind === "select") {
      const rawFrame = pixelToFrameInView(Math.max(0, x), view);
      const candidates = snapCandidatesWithoutClip(drag.baseEdl, null);
      const startSnapped = snapFrameInView(
        drag.startFrameRaw,
        candidates,
        view.framesPerPixel,
      );
      const endSnapped = snapFrameInView(
        rawFrame,
        candidates,
        view.framesPerPixel,
      );
      let startFrame = startSnapped ?? drag.startFrameRaw;
      let endFrame = endSnapped ?? rawFrame;
      if (endFrame < startFrame) {
        const temp = startFrame;
        startFrame = endFrame;
        endFrame = temp;
      }
      setSnapGuide(endSnapped ?? startSnapped ?? null);
      const currentTrackIndex = Math.min(
        drag.baseEdl.tracks.length - 1,
        Math.max(0, Math.floor(y / trackHeight)),
      );
      drag.currentTrackIndex = currentTrackIndex;
      const lo = Math.min(drag.startTrackIndex, currentTrackIndex);
      const hi = Math.max(drag.startTrackIndex, currentTrackIndex);
      const trackIds = drag.baseEdl.tracks
        .slice(lo, hi + 1)
        .map((track) => track.id);
      if (endFrame > startFrame) {
        onSelectionChange({ startFrame, endFrame, trackIds });
      }
      return;
    }

    const clipId = drag.clipId;
    if (clipId === null) return;
    const clip = drag.baseEdl.clips.find((c) => c.id === clipId);
    if (!clip) return;

    if (drag.kind === "move") {
      const rawFrame = pixelToFrameInView(Math.max(0, x), view);
      let newStart = clip.startFrame + (rawFrame - drag.startFrameRaw);
      if (newStart < 0n) newStart = 0n;
      const trackIndexRaw = Math.floor(y / trackHeight);
      const targetTrackId =
        trackIndexRaw >= drag.baseEdl.tracks.length
          ? null
          : (drag.baseEdl.tracks[Math.max(0, trackIndexRaw)]?.id ?? null);
      const candidates = snapCandidatesWithoutClip(drag.baseEdl, clip.id);
      const leftSnap = snapFrameInView(
        newStart,
        candidates,
        view.framesPerPixel,
      );
      const rightSnap = snapFrameInView(
        newStart + clip.durationFrames,
        candidates,
        view.framesPerPixel,
      );
      let guide: Frame | null = null;
      if (leftSnap !== null && rightSnap !== null) {
        const leftDist = Math.abs(Number(leftSnap - newStart));
        const rightDist = Math.abs(
          Number(rightSnap - (newStart + clip.durationFrames)),
        );
        if (leftDist <= rightDist) {
          newStart = leftSnap;
          guide = leftSnap;
        } else {
          newStart += rightSnap - (newStart + clip.durationFrames);
          guide = rightSnap;
        }
      } else if (leftSnap !== null) {
        newStart = leftSnap;
        guide = leftSnap;
      } else if (rightSnap !== null) {
        newStart += rightSnap - (newStart + clip.durationFrames);
        guide = rightSnap;
      }
      if (newStart < 0n) {
        newStart = 0n;
        guide = null;
      }
      setSnapGuide(guide);
      const nextEdl = moveClip(drag.baseEdl, clip.id, newStart, targetTrackId);
      const changed = nextEdl !== drag.baseEdl;
      drag.previewEdl = changed ? nextEdl : null;
      setPreviewEdl(changed ? nextEdl : null);
      return;
    }

    // Trim / stretch handle drag (preview only, one command on release).
    const rawTarget = pixelToFrameInView(Math.max(0, x), view);
    const candidates = snapCandidatesWithoutClip(drag.baseEdl, clip.id);
    const snapped = snapFrameInView(rawTarget, candidates, view.framesPerPixel);
    const target = snapped ?? rawTarget;
    setSnapGuide(snapped);
    let nextEdl: Edl;
    if (drag.kind === "trim-left" || drag.kind === "trim-right") {
      nextEdl = trimClipEdge(
        drag.baseEdl,
        clip.id,
        drag.kind === "trim-left" ? "left" : "right",
        target,
      );
    } else {
      nextEdl = stretchClipEdge(
        drag.baseEdl,
        clip.id,
        drag.kind === "stretch-left" ? "left" : "right",
        target,
      );
    }
    const changed = nextEdl !== drag.baseEdl;
    drag.previewEdl = changed ? nextEdl : null;
    setPreviewEdl(changed ? nextEdl : null);
  };

  const finishPointerDrag = (
    event: React.PointerEvent<HTMLDivElement>,
    commit: boolean,
  ) => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    try {
      event.currentTarget.releasePointerCapture(drag.pointerId);
    } catch {
      // Pointer capture release is best-effort.
    }
    setSnapGuide(null);
    if (drag.kind === "select") {
      if (commit && !drag.moved) {
        onSeek(drag.startFrameRaw);
      }
      return;
    }
    if (commit && drag.previewEdl !== null) {
      const finalEdl = drag.previewEdl;
      const label =
        drag.kind === "move"
          ? "Move clip"
          : drag.kind.startsWith("trim")
            ? "Trim clip"
            : "Stretch clip";
      onApplyEdit(label, () => finalEdl);
    }
    setPreviewEdl(null);
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    finishPointerDrag(event, true);
  };

  const handlePointerCancel = (event: React.PointerEvent<HTMLDivElement>) => {
    finishPointerDrag(event, false);
  };

  const commitBadgeEdit = () => {
    if (!badgeOpenRef.current) return;
    const edit = badgeEdit;
    if (!edit) return;
    badgeOpenRef.current = false;
    setBadgeEdit(null);
    const raw = edit.value.trim().replace(",", ".");
    if (!raw) return;
    const percent = Number(raw);
    if (!Number.isFinite(percent) || percent <= 0) return;
    const clip = edl.clips.find((c) => c.id === edit.clipId);
    if (!clip) return;
    if (Math.abs(clipSpeedPercent(clip) - percent) < 0.0005) return;
    const clipId = edit.clipId;
    onApplyEdit("Stretch clip", (state) =>
      setClipSpeedPercent(state, clipId, percent),
    );
  };

  const handleDoubleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const hit = hitTestClipAt(
      edl,
      view,
      trackHeight,
      0,
      x,
      y,
      edl.selectedClipIds,
    );
    if (hit) {
      onSelectClips([hit.clip.id], hit.clip.trackId);
    }
  };

  const handleContextMenu = (event: React.MouseEvent<HTMLDivElement>) => {
    if (selectionRef.current === null) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const rawTrackIndex = Math.floor(y / trackHeight);
    const track =
      rawTrackIndex >= 0 && rawTrackIndex < edl.tracks.length
        ? edl.tracks[rawTrackIndex]
        : undefined;
    const frame = pixelToFrameInView(x, view);
    if (!isFrameInsideSelection(selectionRef.current, frame, track?.id)) {
      selectionRef.current = null;
      onSelectionChange(null);
    }
    // Do not preventDefault: the native context menu must still open.
  };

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
      onPointerLeave={() => {
        if (!dragRef.current) {
          setSnapGuide(null);
          setCursor("default");
        }
      }}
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
            setBadgeEdit({
              ...badgeEdit,
              value: event.target.value,
            });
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
              badgeCancelRef.current = true;
              badgeOpenRef.current = false;
              setBadgeEdit(null);
            }
          }}
          onBlur={() => {
            if (badgeCancelRef.current) {
              badgeCancelRef.current = false;
              return;
            }
            commitBadgeEdit();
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
