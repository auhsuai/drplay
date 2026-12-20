import { useEffect, useMemo, useRef } from "react";
import { Plus } from "lucide-react";
import type { Edl } from "../../../audioEditor/edl";
import {
  framesPerPixelToPixelsPerSecond,
  type Frame,
  type FrameTimelineView,
} from "../../../audioEditor/timeline";
import {
  AUDIO_EDITOR_COLORS,
  TRACK_SELECTED_BORDER,
  getTrackVisualLevel,
} from "../../../audioEditor/theme";
import {
  formatRulerLabel,
  rulerStepSeconds,
  rulerTickFrames,
} from "../../../audioEditor/waveform";
import type { EditTransform } from "../../../audioEditor/editing";
import { WaveformLanes, type WaveformSelection } from "../WaveformLanes";
import type { SourceRuntimeInfo } from "../waveformDrawing";
import type { TrackFormatBitDepth } from "../TrackMenu";
import { METER_SILENCE_DB } from "../../../audioEditor/meterScale";
import { TrackPanel } from "./TrackPanel";
import { RULER_HEIGHT, useWorkspaceRuler } from "./useWorkspaceRuler";
import { useWorkspaceScroll } from "./useWorkspaceScroll";

const TRACK_HEIGHT_REMEMBERED = 96;
const TRACK_HEIGHT_FIT = 64;
const SCROLLBAR_BAR_HEIGHT = 12;
const SCROLLBAR_ROW_HEIGHT = 24;
const FALLBACK_RULER_HORIZON_PX = 2400;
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
  const hasRealClips = edl.clips.some((clip) => clip.sourceId);
  const viewRef = useRef(view);
  useEffect(() => {
    viewRef.current = view;
  }, [view]);

  const {
    timelineRef,
    scrollbarRef,
    viewportWidth,
    scrollMetrics,
    handleViewChange,
    handleThumbPointerDown,
    handleThumbPointerMove,
    finishThumbDrag,
    handleThumbLostPointerCapture,
    handleScrollbarTrackPointerDown,
    handleScrollbarKeyDown,
  } = useWorkspaceScroll({
    edl,
    hasRealClips,
    view,
    viewRef,
    onViewChange,
    onViewportWidthChange,
  });

  const {
    rulerPlayheadCanvasRef,
    displayPlayheadFrame,
    isDraggingPlayhead,
    rulerCursor,
    getDisplayPlayheadFrame,
    handleRulerPointerDown,
    handleRulerPointerMove,
    finishRulerPointerDrag,
    handleRulerLostPointerCapture,
    handleRulerPointerLeave,
  } = useWorkspaceRuler({
    edl,
    hasRealClips,
    view,
    viewRef,
    viewportWidth,
    playheadFrame,
    getPlayheadFrame,
    selection,
    onSeek,
    onSelectionChange,
  });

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
              onPointerLeave={handleRulerPointerLeave}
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
