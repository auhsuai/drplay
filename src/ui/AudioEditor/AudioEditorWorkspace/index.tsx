import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Plus } from "lucide-react";
import type { Edl, Track } from "../../../audioEditor/edl";
import {
  framesPerPixelToPixelsPerSecond,
  frameToPixelInView,
  pixelToFrameInView,
  secondsToFrames,
  type Frame,
  type FrameTimelineView,
} from "../../../audioEditor/timeline";
import {
  AUDIO_EDITOR_COLORS,
  TRACK_SELECTED_BORDER,
  getTrackLevelStyle,
  getTrackVisualLevel,
} from "../../../audioEditor/theme";
import {
  formatRulerLabel,
  rulerStepSeconds,
  rulerTickFrames,
} from "../../../audioEditor/waveform";
import { projectDurationFrames } from "../../../audioEditor/project";
import type { EditTransform } from "../../../audioEditor/editing";
import { WaveformLanes, type WaveformSelection } from "../WaveformLanes";
import {
  drawPlayheadHandleLayer,
  hitTestPlayheadHandle,
  selectionPixelSpan,
  type SourceRuntimeInfo,
} from "../waveformDrawing";
import { TrackMenu, type TrackFormatBitDepth } from "../TrackMenu";
import { TrackMeter } from "../TrackMeter";
import { METER_SILENCE_DB } from "../../../audioEditor/meterScale";
import {
  SCROLLBAR_KEY_STEP_RATIO,
  SCROLLBAR_PAGE_STEP_RATIO,
  clampViewStartFrame,
  computeEditorScrollMetrics,
  scrollViewToRatio,
  scrollViewToScrollX,
} from "../scrollMetrics";

const TRACK_HEIGHT_REMEMBERED = 96;
const TRACK_HEIGHT_FIT = 64;
const RULER_HEIGHT = 28;
const SCROLLBAR_VIEWPORT_FALLBACK = 900;
const SCROLLBAR_BAR_HEIGHT = 12;
const SCROLLBAR_ROW_HEIGHT = 24;
const FALLBACK_RULER_HORIZON_PX = 2400;
const MIN_DB = -60;
const MAX_DB = 6;
const EMPTY_TRACK_LEVELS: Record<string, number> = {};

interface AudioEditorWorkspaceProps {
  edl: Edl;
  isPlaying: boolean;
  trackLevelsDb?: Record<string, number>;
  fitTrackHeight: boolean;
  view: FrameTimelineView;
  playheadFrame: Frame;
  getPlayheadFrame: () => Frame;
  selection: WaveformSelection | null;
  sources: Record<string, SourceRuntimeInfo>;
  waveformVersion: number;
  loadingStatus?: string | null;
  projectError?: string | null;
  splitToolActive: boolean;
  onViewChange: (view: FrameTimelineView) => void;
  onSelectionChange: (selection: WaveformSelection | null) => void;
  onSeek: (frame: Frame) => void;
  onSelectTrack: (trackId: string) => void;
  onSelectClips: (clipIds: string[], trackId?: string) => void;
  onApplyEdit: (label: string, transform: EditTransform) => void;
  onVolumeChange: (trackId: string, volumeDb: number) => void;
  onToggleMute: (trackId: string, muted: boolean) => void;
  onToggleSolo: (trackId: string, solo: boolean) => void;
  onRenameTrack: (trackId: string) => void;
  onDuplicateTrack: (trackId: string) => void;
  onDeleteTrack: (trackId: string) => void;
  onTrackFormat: (trackId: string, bitDepth: TrackFormatBitDepth) => void;
  onTrackRate: (trackId: string, sampleRate: number) => void;
  onResampleTrack: (trackId: string) => void;
  onApplySetup: (trackId: string) => void;
  onViewportWidthChange?: (width: number) => void;
}

interface TrackMenuCallbacks {
  onRename: (trackId: string) => void;
  onDuplicate: (trackId: string) => void;
  onDelete: (trackId: string) => void;
  onFormat: (trackId: string, bitDepth: TrackFormatBitDepth) => void;
  onRate: (trackId: string, sampleRate: number) => void;
  onResample: (trackId: string) => void;
  onApplySetup: (trackId: string) => void;
}

export function AudioEditorWorkspace({
  edl,
  isPlaying,
  trackLevelsDb = EMPTY_TRACK_LEVELS,
  fitTrackHeight,
  view,
  playheadFrame,
  getPlayheadFrame,
  selection,
  sources,
  waveformVersion,
  loadingStatus,
  projectError,
  splitToolActive,
  onViewChange,
  onSelectionChange,
  onSeek,
  onSelectTrack,
  onSelectClips,
  onApplyEdit,
  onVolumeChange,
  onToggleMute,
  onToggleSolo,
  onRenameTrack,
  onDuplicateTrack,
  onDeleteTrack,
  onTrackFormat,
  onTrackRate,
  onResampleTrack,
  onApplySetup,
  onViewportWidthChange,
}: AudioEditorWorkspaceProps) {
  const colors = AUDIO_EDITOR_COLORS;
  const trackHeight = fitTrackHeight
    ? TRACK_HEIGHT_FIT
    : TRACK_HEIGHT_REMEMBERED;
  const anySolo = edl.tracks.some((track) => track.solo);
  const selectedTrackIndex = edl.tracks.findIndex(
    (track) => track.id === edl.selectedTrackId,
  );
  const pixelsPerSecond = framesPerPixelToPixelsPerSecond(
    view.framesPerPixel,
    edl.sampleRate,
  );
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const scrollbarRef = useRef<HTMLDivElement | null>(null);
  const scrollDragRef = useRef<{
    pointerId: number;
    startClientX: number;
    startScrollX: number;
    contentWidth: number;
    trackWidth: number;
  } | null>(null);
  const [viewportWidth, setViewportWidth] = useState(
    SCROLLBAR_VIEWPORT_FALLBACK,
  );

  useEffect(() => {
    const element = timelineRef.current;
    if (!element) return;
    const update = () => {
      const width = Math.max(
        1,
        Math.round(element.getBoundingClientRect().width),
      );
      setViewportWidth((prev) => (prev === width ? prev : width));
    };
    update();
    onViewportWidthChange?.(viewportWidth);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, [onViewportWidthChange, viewportWidth]);

  const hasRealClips = edl.clips.some((clip) => clip.sourceId);
  const rulerPlayheadCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const playheadDragRef = useRef<{
    pointerId: number;
    frame: Frame;
  } | null>(null);
  const draggingPlayheadRef = useRef<Frame | null>(null);
  const viewRef = useRef(view);
  const selectionRef = useRef(selection);
  const [draggingPlayheadFrame, setDraggingPlayheadFrame] =
    useState<Frame | null>(null);
  const [rulerCursor, setRulerCursor] = useState<
    "default" | "grab" | "grabbing"
  >("default");
  useEffect(() => {
    viewRef.current = view;
  }, [view]);
  useEffect(() => {
    selectionRef.current = selection;
  }, [selection]);

  const displayPlayheadFrame = draggingPlayheadFrame ?? playheadFrame;
  const getDisplayPlayheadFrame = useCallback((): Frame => {
    const dragging = draggingPlayheadRef.current;
    return dragging !== null ? dragging : getPlayheadFrame();
  }, [getPlayheadFrame]);
  const maxPlayheadFrame = useMemo(() => {
    if (!hasRealClips) return secondsToFrames(20, edl.sampleRate);
    return projectDurationFrames(edl);
  }, [edl, hasRealClips]);
  const clampPlayheadFrame = (frame: Frame): Frame =>
    frame < 0n ? 0n : frame > maxPlayheadFrame ? maxPlayheadFrame : frame;

  const isDraggingPlayhead = draggingPlayheadFrame !== null;
  useEffect(() => {
    if (!isDraggingPlayhead) return;
    const previousCursor = document.body.style.cursor;
    document.body.style.cursor = "grabbing";
    return () => {
      document.body.style.cursor = previousCursor;
    };
  }, [isDraggingPlayhead]);

  // Ruler handle overlay: ~60 fps RAF redraw reading the live playhead frame
  // (interpolated while playing, preview while dragging) without touching IPC.
  useEffect(() => {
    const canvas = rulerPlayheadCanvasRef.current;
    if (!canvas) return;
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    let raf = 0;
    let lastKey = "";
    const tick = () => {
      const frame = getDisplayPlayheadFrame();
      const currentView = viewRef.current;
      const currentSelection = selectionRef.current;
      const cssWidth = Math.max(1, viewportWidth);
      const pixelWidth = Math.max(1, Math.round(cssWidth * dpr));
      const pixelHeight = Math.max(1, Math.round(RULER_HEIGHT * dpr));
      if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
      if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
      const x = Math.round(frameToPixelInView(frame, currentView));
      const span = selectionPixelSpan(currentSelection, currentView, cssWidth);
      const key = `${String(x)}:${String(cssWidth)}:${
        span ? `${String(span.left)}:${String(span.right)}` : ""
      }`;
      if (key !== lastKey) {
        lastKey = key;
        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          drawPlayheadHandleLayer(
            ctx,
            cssWidth,
            RULER_HEIGHT,
            currentView,
            frame,
            currentSelection,
          );
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
    };
  }, [getDisplayPlayheadFrame, viewportWidth]);

  const handleRulerPointerDown = (
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    if (event.button !== 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const livePlayheadFrame = getDisplayPlayheadFrame();
    if (!hitTestPlayheadHandle(x, y, livePlayheadFrame, view, RULER_HEIGHT)) {
      if (selection !== null) onSelectionChange(null);
      onSeek(clampPlayheadFrame(pixelToFrameInView(x, view)));
      return;
    }
    event.preventDefault();
    playheadDragRef.current = {
      pointerId: event.pointerId,
      frame: livePlayheadFrame,
    };
    draggingPlayheadRef.current = livePlayheadFrame;
    setDraggingPlayheadFrame(livePlayheadFrame);
    setRulerCursor("grabbing");
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture unavailable in synthetic/jsdom events.
    }
  };

  const handleRulerPointerMove = (
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const drag = playheadDragRef.current;
    if (drag === null) {
      const y = event.clientY - rect.top;
      const overHandle = hitTestPlayheadHandle(
        x,
        y,
        getDisplayPlayheadFrame(),
        view,
        RULER_HEIGHT,
      );
      const nextCursor = overHandle ? "grab" : "default";
      setRulerCursor((prev) => (prev === nextCursor ? prev : nextCursor));
      return;
    }
    if (event.pointerId !== drag.pointerId) return;
    const frame = clampPlayheadFrame(pixelToFrameInView(x, view));
    drag.frame = frame;
    draggingPlayheadRef.current = frame;
    setDraggingPlayheadFrame(frame);
  };

  const finishRulerPointerDrag = (
    event: React.PointerEvent<HTMLDivElement>,
    commit: boolean,
  ) => {
    const drag = playheadDragRef.current;
    if (drag === null || event.pointerId !== drag.pointerId) return;
    playheadDragRef.current = null;
    try {
      event.currentTarget.releasePointerCapture(drag.pointerId);
    } catch {
      // Pointer capture release is best-effort.
    }
    draggingPlayheadRef.current = null;
    setDraggingPlayheadFrame(null);
    if (commit) {
      onSeek(drag.frame);
      const rect = event.currentTarget.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      setRulerCursor(
        hitTestPlayheadHandle(x, y, drag.frame, view, RULER_HEIGHT)
          ? "grab"
          : "default",
      );
    } else {
      setRulerCursor("default");
    }
  };

  const handleRulerLostPointerCapture = () => {
    if (playheadDragRef.current === null) return;
    playheadDragRef.current = null;
    draggingPlayheadRef.current = null;
    setDraggingPlayheadFrame(null);
    setRulerCursor("default");
  };

  const edlState = useMemo(
    () =>
      JSON.stringify({
        sampleRate: edl.sampleRate,
        selectedTrackId: edl.selectedTrackId,
        selectedClipIds: edl.selectedClipIds,
        tracks: edl.tracks.map((track) => ({
          id: track.id,
          name: track.name,
          volumeDb: track.volumeDb,
          muted: track.muted,
          solo: track.solo,
          color: track.color,
          format: track.format
            ? {
                ...track.format,
                durationFrames: String(track.format.durationFrames),
              }
            : null,
        })),
        clips: edl.clips.map((clip) => ({
          ...clip,
          startFrame: String(clip.startFrame),
          durationFrames: String(clip.durationFrames),
          offsetFrames: String(clip.offsetFrames),
          sourceFormat: clip.sourceFormat
            ? {
                ...clip.sourceFormat,
                durationFrames: String(clip.sourceFormat.durationFrames),
              }
            : undefined,
        })),
        selection: selection
          ? {
              startFrame: String(selection.startFrame),
              endFrame: String(selection.endFrame),
              trackIds: selection.trackIds,
            }
          : null,
      }),
    [edl, selection],
  );

  const contentFrames = useMemo(() => {
    if (!hasRealClips) {
      return secondsToFrames(20, edl.sampleRate);
    }
    const duration = Number(projectDurationFrames(edl));
    return BigInt(Math.max(duration + edl.sampleRate * 2, edl.sampleRate * 10));
  }, [edl, hasRealClips]);
  const scrollMetrics = computeEditorScrollMetrics(
    view,
    contentFrames,
    viewportWidth,
  );

  // One clamping gate for every scroll path (wheel, drag, keys): zoom changes
  // (framesPerPixel differs) pass through untouched; scroll updates clamp the
  // start frame so the timeline can never go negative or past its end.
  const handleViewChange = useCallback(
    (next: FrameTimelineView) => {
      if (next.framesPerPixel !== viewRef.current.framesPerPixel) {
        onViewChange(next);
        return;
      }
      const clampedStart = clampViewStartFrame(
        next.viewStartFrame,
        contentFrames,
        viewportWidth,
        next.framesPerPixel,
      );
      onViewChange(
        clampedStart === next.viewStartFrame
          ? next
          : {
              framesPerPixel: next.framesPerPixel,
              viewStartFrame: clampedStart,
            },
      );
    },
    [contentFrames, onViewChange, viewportWidth],
  );

  const handleThumbPointerDown = (
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    if (event.button !== 0 || scrollMetrics.maxScroll <= 0) return;
    event.preventDefault();
    event.stopPropagation();
    const track = scrollbarRef.current;
    if (!track) return;
    const rect = track.getBoundingClientRect();
    if (rect.width <= 0) return;
    scrollDragRef.current = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startScrollX: scrollMetrics.scrollX,
      contentWidth: scrollMetrics.contentWidth,
      trackWidth: rect.width,
    };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture unavailable in synthetic/jsdom events.
    }
  };

  const handleThumbPointerMove = (
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    const drag = scrollDragRef.current;
    if (drag === null || event.pointerId !== drag.pointerId) return;
    const deltaScrollPx =
      ((event.clientX - drag.startClientX) * drag.contentWidth) /
      Math.max(1, drag.trackWidth);
    const nextScrollX = Math.min(
      scrollMetrics.maxScroll,
      Math.max(0, drag.startScrollX + deltaScrollPx),
    );
    handleViewChange(
      scrollViewToScrollX(view, contentFrames, viewportWidth, nextScrollX),
    );
  };

  const finishThumbDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = scrollDragRef.current;
    if (drag === null || event.pointerId !== drag.pointerId) return;
    scrollDragRef.current = null;
    try {
      event.currentTarget.releasePointerCapture(drag.pointerId);
    } catch {
      // Pointer capture release is best-effort.
    }
  };

  const handleThumbLostPointerCapture = (
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    if (scrollDragRef.current?.pointerId === event.pointerId) {
      scrollDragRef.current = null;
    }
  };

  const handleScrollbarTrackPointerDown = (
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    if (event.button !== 0 || scrollMetrics.maxScroll <= 0) return;
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const thumbWidthPx = rect.width * (scrollMetrics.thumbWidthPct / 100);
    const travelPx = Math.max(1, rect.width - thumbWidthPx);
    const ratio = Math.min(
      1,
      Math.max(0, (event.clientX - rect.left - thumbWidthPx / 2) / travelPx),
    );
    handleViewChange(
      scrollViewToRatio(view, contentFrames, viewportWidth, ratio),
    );
  };

  const handleScrollbarKeyDown = (
    event: React.KeyboardEvent<HTMLDivElement>,
  ) => {
    if (scrollMetrics.maxScroll <= 0) return;
    const keyStepPx = Math.max(1, viewportWidth * SCROLLBAR_KEY_STEP_RATIO);
    const pageStepPx = Math.max(1, viewportWidth * SCROLLBAR_PAGE_STEP_RATIO);
    let nextScrollX: number;
    switch (event.key) {
      case "ArrowLeft":
        nextScrollX = scrollMetrics.scrollX - keyStepPx;
        break;
      case "ArrowRight":
        nextScrollX = scrollMetrics.scrollX + keyStepPx;
        break;
      case "PageUp":
        nextScrollX = scrollMetrics.scrollX - pageStepPx;
        break;
      case "PageDown":
        nextScrollX = scrollMetrics.scrollX + pageStepPx;
        break;
      case "Home":
        nextScrollX = 0;
        break;
      case "End":
        nextScrollX = scrollMetrics.maxScroll;
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    handleViewChange(
      scrollViewToScrollX(view, contentFrames, viewportWidth, nextScrollX),
    );
  };

  const rulerStep = rulerStepSeconds(pixelsPerSecond);
  const ticks = rulerTickFrames(
    view,
    edl.sampleRate,
    rulerStep,
    -120,
    FALLBACK_RULER_HORIZON_PX,
  );

  return (
    <div
      data-testid="editor-workspace"
      data-playing={String(isPlaying)}
      data-pixels-per-second={String(pixelsPerSecond)}
      className="flex-1 min-h-0 flex flex-col"
    >
      <div className="flex flex-col flex-1 min-h-0 px-4 pt-3 pb-3">
        <div
          data-testid="editor-surface"
          className="relative flex flex-1 min-h-0 rounded-xl border overflow-hidden"
          style={{ borderColor: colors.border }}
        >
          {/* Left track panels */}
          <div
            className="w-64 shrink-0 flex flex-col border-r"
            style={{
              background: colors.panelBackground,
              borderColor: colors.border,
            }}
          >
            <div
              data-testid="editor-tracks-header"
              className="shrink-0 flex items-center justify-between gap-2 border-b px-3"
              style={{
                height: RULER_HEIGHT,
                borderColor: colors.border,
                background: colors.panelBackground,
              }}
            >
              <div className="flex items-center gap-2 min-w-0">
                <h1
                  className="text-sm font-semibold whitespace-nowrap shrink-0"
                  style={{ color: colors.textPrimary }}
                >
                  Tracks
                </h1>
                {loadingStatus ? (
                  <span
                    data-testid="editor-loading-status"
                    className="text-[10px] truncate"
                    style={{ color: colors.textSecondary }}
                  >
                    {loadingStatus}
                  </span>
                ) : null}
                {projectError ? (
                  <span
                    data-testid="editor-project-error"
                    role="alert"
                    className="text-[10px] truncate"
                    style={{ color: colors.snapGuide }}
                  >
                    {projectError}
                  </span>
                ) : null}
              </div>
              <button
                type="button"
                // shortcut: add-track workflow lands with file import in a later phase.
                onClick={() => undefined}
                className="flex items-center gap-1 px-2 py-0.5 rounded-md bg-brand-primary hover:bg-brand-hover text-white text-xs font-medium transition-colors shrink-0"
              >
                <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                Add track
              </button>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto">
              {edl.tracks.map((track) => (
                <TrackPanel
                  key={track.id}
                  track={track}
                  level={getTrackVisualLevel(
                    track,
                    anySolo,
                    edl.selectedTrackId === track.id,
                  )}
                  levelDb={
                    isPlaying
                      ? (trackLevelsDb[track.id] ?? METER_SILENCE_DB)
                      : METER_SILENCE_DB
                  }
                  height={trackHeight}
                  onSelect={() => {
                    onSelectTrack(track.id);
                  }}
                  onVolumeChange={(db) => {
                    onVolumeChange(track.id, db);
                  }}
                  onToggleMute={() => {
                    onToggleMute(track.id, !track.muted);
                  }}
                  onToggleSolo={() => {
                    onToggleSolo(track.id, !track.solo);
                  }}
                  fallbackSampleRate={edl.sampleRate}
                  menuCallbacks={{
                    onRename: onRenameTrack,
                    onDuplicate: onDuplicateTrack,
                    onDelete: onDeleteTrack,
                    onFormat: onTrackFormat,
                    onRate: onTrackRate,
                    onResample: onResampleTrack,
                    onApplySetup,
                  }}
                />
              ))}
            </div>
          </div>

          {/* Waveform area */}
          <div
            className="flex-1 min-w-0 flex flex-col relative overflow-hidden"
            style={{ background: colors.waveformBackground }}
          >
            {/* Ruler */}
            <div
              data-testid="editor-ruler"
              data-playhead-frame={String(displayPlayheadFrame)}
              data-playhead-dragging={String(isDraggingPlayhead)}
              className="shrink-0 relative border-b"
              style={{
                height: RULER_HEIGHT,
                borderColor: colors.border,
                background: colors.panelBackground,
                cursor: rulerCursor,
              }}
              onPointerDown={handleRulerPointerDown}
              onPointerMove={handleRulerPointerMove}
              onPointerUp={(event) => {
                finishRulerPointerDrag(event, true);
              }}
              onPointerCancel={(event) => {
                finishRulerPointerDrag(event, false);
              }}
              onPointerLeave={() => {
                if (playheadDragRef.current === null) setRulerCursor("default");
              }}
              onLostPointerCapture={handleRulerLostPointerCapture}
              onContextMenu={() => {
                if (selection !== null) onSelectionChange(null);
              }}
            >
              <div className="absolute inset-0 overflow-hidden">
                {ticks.map((tick) => (
                  <div
                    key={tick.seconds}
                    className="absolute top-0 bottom-0 flex items-end pb-1 text-[10px]"
                    style={{
                      left: tick.x,
                      color: colors.textSecondary,
                    }}
                  >
                    <span
                      className="absolute top-0 bottom-0 w-px"
                      style={{ background: colors.border }}
                      aria-hidden="true"
                    />
                    <span className="pl-1 whitespace-nowrap">
                      {formatRulerLabel(tick.seconds, rulerStep)}
                    </span>
                  </div>
                ))}
              </div>
              <canvas
                ref={rulerPlayheadCanvasRef}
                data-testid="editor-ruler-playhead"
                className="absolute left-0 top-0 pointer-events-none"
                style={{ width: "100%", height: RULER_HEIGHT }}
                aria-hidden="true"
              />
            </div>

            {/* Canvas layers */}
            <div
              id="editor-timeline"
              ref={timelineRef}
              className="flex-1 min-h-0 relative overflow-hidden"
            >
              <WaveformLanes
                edl={edl}
                view={view}
                trackHeight={trackHeight}
                selection={selection}
                sources={sources}
                waveformVersion={waveformVersion}
                splitToolActive={splitToolActive}
                getPlayheadFrame={getDisplayPlayheadFrame}
                onViewChange={handleViewChange}
                onSelectionChange={onSelectionChange}
                onSeek={onSeek}
                onSelectTrack={onSelectTrack}
                onSelectClips={onSelectClips}
                onApplyEdit={onApplyEdit}
              />
            </div>

            {/* Horizontal scrollbar lives inside the editor surface, docked
                under the waveform lanes like auda's track-area scrollbar. */}
            <div
              data-testid="editor-scrollbar-row"
              className="shrink-0 border-t px-2 flex items-center"
              style={{
                height: SCROLLBAR_ROW_HEIGHT,
                borderColor: colors.border,
                background: colors.panelBackground,
              }}
            >
              <div
                ref={scrollbarRef}
                role="scrollbar"
                aria-label="Timeline horizontal scroll"
                aria-controls="editor-timeline"
                aria-orientation="horizontal"
                aria-valuemin={0}
                aria-valuemax={Math.round(scrollMetrics.maxScroll)}
                aria-valuenow={Math.min(
                  Math.round(scrollMetrics.maxScroll),
                  Math.round(scrollMetrics.scrollX),
                )}
                tabIndex={0}
                className="relative w-full rounded-full select-none touch-none cursor-pointer"
                style={{
                  height: SCROLLBAR_BAR_HEIGHT,
                  background: colors.waveformBackground,
                }}
                onPointerDown={handleScrollbarTrackPointerDown}
                onKeyDown={handleScrollbarKeyDown}
              >
                <div
                  data-testid="editor-scrollbar-thumb"
                  className="absolute top-0 left-0 rounded-full cursor-grab active:cursor-grabbing touch-none"
                  style={{
                    height: SCROLLBAR_BAR_HEIGHT,
                    left: `${String(scrollMetrics.thumbLeftPct)}%`,
                    width: `${String(scrollMetrics.thumbWidthPct)}%`,
                    background: colors.border,
                  }}
                  onPointerDown={handleThumbPointerDown}
                  onPointerMove={handleThumbPointerMove}
                  onPointerUp={finishThumbDrag}
                  onPointerCancel={finishThumbDrag}
                  onLostPointerCapture={handleThumbLostPointerCapture}
                />
              </div>
            </div>
          </div>
          {selectedTrackIndex >= 0 ? (
            <div
              data-testid="editor-selected-track-border"
              data-track-id={edl.selectedTrackId ?? undefined}
              aria-hidden="true"
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                top: RULER_HEIGHT + selectedTrackIndex * trackHeight,
                height: trackHeight,
                border: `${String(TRACK_SELECTED_BORDER.widthPx)}px solid ${TRACK_SELECTED_BORDER.color}`,
                borderRadius: TRACK_SELECTED_BORDER.radiusPx,
                pointerEvents: "none",
                zIndex: 20,
                boxSizing: "border-box",
              }}
            />
          ) : null}
        </div>
      </div>
      {/* Playhead frame kept by parent; attribute makes seek position testable. */}
      <span
        data-testid="editor-playhead-frame"
        className="sr-only"
        aria-hidden="true"
      >
        {String(playheadFrame)}
      </span>
      <span
        data-testid="editor-edl-state"
        className="sr-only"
        aria-hidden="true"
      >
        {edlState}
      </span>
    </div>
  );
}

function TrackPanel({
  track,
  level,
  levelDb,
  height,
  fallbackSampleRate,
  menuCallbacks,
  onSelect,
  onVolumeChange,
  onToggleMute,
  onToggleSolo,
}: {
  track: Track;
  level: "selected" | "normal" | "muted";
  levelDb: number;
  height: number;
  fallbackSampleRate: number;
  menuCallbacks: TrackMenuCallbacks;
  onSelect: () => void;
  onVolumeChange: (volumeDb: number) => void;
  onToggleMute: () => void;
  onToggleSolo: () => void;
}) {
  const colors = AUDIO_EDITOR_COLORS;
  const style = getTrackLevelStyle(track.color, level);
  return (
    <div
      data-testid={`editor-track-${track.id}`}
      data-level={level}
      data-color={track.color}
      className="relative border-b flex items-stretch"
      style={{
        height,
        borderColor: colors.border,
        background: style.panelBackground,
      }}
    >
      <span
        data-testid={`editor-track-color-${track.id}`}
        aria-hidden="true"
        className="absolute inset-y-0 left-0.5 w-1"
        style={{ background: track.color }}
      />
      <div
        className="flex-1 min-w-0 px-3 flex flex-col justify-center gap-1.5"
        style={{ opacity: style.panelContentOpacity }}
      >
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={onSelect}
            className="text-sm font-medium truncate text-left min-w-0"
            style={{ color: colors.textPrimary }}
          >
            <span>{track.name}</span>
          </button>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              aria-label={`Mute ${track.name}`}
              aria-pressed={track.muted}
              onClick={onToggleMute}
              className="w-6 h-6 rounded-md text-xs font-semibold transition-colors"
              style={{
                background: track.muted ? colors.volumePurple : "transparent",
                color: track.muted ? "#ffffff" : colors.textSecondary,
                border: `1px solid ${colors.border}`,
              }}
            >
              M
            </button>
            <button
              type="button"
              aria-label={`Solo ${track.name}`}
              aria-pressed={track.solo}
              onClick={onToggleSolo}
              className="w-6 h-6 rounded-md text-xs font-semibold transition-colors"
              style={{
                background: track.solo ? colors.volumePurple : "transparent",
                color: track.solo ? "#ffffff" : colors.textSecondary,
                border: `1px solid ${colors.border}`,
              }}
            >
              S
            </button>
            <TrackMenu
              track={track}
              fallbackSampleRate={fallbackSampleRate}
              onRename={menuCallbacks.onRename}
              onDuplicate={menuCallbacks.onDuplicate}
              onDelete={menuCallbacks.onDelete}
              onFormat={menuCallbacks.onFormat}
              onRate={menuCallbacks.onRate}
              onResample={menuCallbacks.onResample}
              onApplySetup={menuCallbacks.onApplySetup}
            />
          </div>
        </div>
        <div className="flex items-center gap-2">
          <input
            type="range"
            aria-label={`Volume ${track.name}`}
            min={MIN_DB}
            max={MAX_DB}
            step={0.1}
            value={track.volumeDb}
            onChange={(event) => {
              onVolumeChange(Number(event.target.value));
            }}
            className="flex-1 min-w-0 h-1.5 cursor-pointer"
            style={{ accentColor: colors.volumePurple }}
          />
          <span
            data-testid={`editor-volume-${track.id}`}
            className="text-xs tabular-nums w-14 text-right shrink-0"
            style={{ color: colors.textSecondary }}
          >
            {track.volumeDb.toFixed(1)} dB
          </span>
        </div>
      </div>
      <div
        className="shrink-0 flex items-stretch border-l pr-2"
        style={{ borderColor: colors.border }}
      >
        <TrackMeter trackId={track.id} levelDb={levelDb} />
      </div>
    </div>
  );
}
