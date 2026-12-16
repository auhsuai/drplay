import { useMemo } from "react";
import { MoreHorizontal, Plus } from "lucide-react";
import type { Clip, Edl, Track } from "../../audioEditor/edl";
import {
  frameToPixel,
  framesToSeconds,
  type TimelineView,
} from "../../audioEditor/timeline";
import {
  AUDIO_EDITOR_COLORS,
  TRACK_LEVEL_STYLES,
  getTrackVisualLevel,
} from "../../audioEditor/theme";
import {
  SAMPLE_PLAYHEAD_SECONDS,
  SAMPLE_SNAP_SECONDS,
} from "../../audioEditor/sampleProject";

const TRACK_HEIGHT_REMEMBERED = 96;
const TRACK_HEIGHT_FIT = 64;
const RULER_HEIGHT = 28;
const WAVEFORM_BARS = 96;
const RULER_SECONDS_HORIZON = 60;
const SCROLLBAR_VIEWPORT_FALLBACK = 900;
const TIMELINE_CONTENT_SECONDS = 20;
const MIN_DB = -60;
const MAX_DB = 6;

interface AudioEditorWorkspaceProps {
  edl: Edl;
  isPlaying: boolean;
  fitTrackHeight: boolean;
  pixelsPerSecond: number;
  scrollX: number;
  onScrollXChange: (scrollX: number) => void;
  onSelectTrack: (trackId: string) => void;
  onVolumeChange: (trackId: string, volumeDb: number) => void;
  onToggleMute: (trackId: string, muted: boolean) => void;
  onToggleSolo: (trackId: string, solo: boolean) => void;
}

function waveformHeights(seed: string): number[] {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  }
  const bars: number[] = [];
  for (let i = 0; i < WAVEFORM_BARS; i++) {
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

export function AudioEditorWorkspace({
  edl,
  isPlaying,
  fitTrackHeight,
  pixelsPerSecond,
  scrollX,
  onScrollXChange,
  onSelectTrack,
  onVolumeChange,
  onToggleMute,
  onToggleSolo,
}: AudioEditorWorkspaceProps) {
  const colors = AUDIO_EDITOR_COLORS;
  const view: TimelineView = {
    sampleRate: edl.sampleRate,
    pixelsPerSecond,
    scrollX,
  };
  const trackHeight = fitTrackHeight
    ? TRACK_HEIGHT_FIT
    : TRACK_HEIGHT_REMEMBERED;
  const anySolo = edl.tracks.some((track) => track.solo);
  const playheadX = frameToPixel(
    BigInt(Math.round(SAMPLE_PLAYHEAD_SECONDS * edl.sampleRate)),
    view,
  );
  const snapX = frameToPixel(
    BigInt(Math.round(SAMPLE_SNAP_SECONDS * edl.sampleRate)),
    view,
  );
  const contentWidth = TIMELINE_CONTENT_SECONDS * pixelsPerSecond;
  const maxScroll = Math.max(0, contentWidth - SCROLLBAR_VIEWPORT_FALLBACK);
  const thumbWidthPct = Math.min(
    100,
    (SCROLLBAR_VIEWPORT_FALLBACK / contentWidth) * 100,
  );
  const thumbLeftPct =
    maxScroll > 0
      ? (Math.min(maxScroll, Math.max(0, scrollX)) / maxScroll) *
        (100 - thumbWidthPct)
      : 0;

  const clipsByTrack = useMemo(() => {
    const map = new Map<string, Clip[]>();
    for (const clip of edl.clips) {
      const list = map.get(clip.trackId) ?? [];
      list.push(clip);
      map.set(clip.trackId, list);
    }
    return map;
  }, [edl.clips]);

  const rulerStep = pixelsPerSecond < 50 ? 5 : 1;
  const ticks: number[] = [];
  for (let s = 0; s <= RULER_SECONDS_HORIZON; s += rulerStep) {
    const x = s * pixelsPerSecond - scrollX;
    if (x >= -80 && x <= 2400) ticks.push(s);
  }

  return (
    <div
      data-testid="editor-workspace"
      data-playing={String(isPlaying)}
      data-pixels-per-second={String(pixelsPerSecond)}
      className="flex-1 min-h-0 flex flex-col"
    >
      <div className="flex items-center justify-between px-4 py-3">
        <h1
          className="text-lg font-semibold"
          style={{ color: colors.textPrimary }}
        >
          Tracks
        </h1>
        <button
          type="button"
          // shortcut: add-track workflow lands in phase 2 with real audio import.
          onClick={() => undefined}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-brand-primary hover:bg-brand-hover text-white text-sm font-medium transition-colors"
        >
          <Plus className="w-4 h-4" aria-hidden="true" />
          Add track
        </button>
      </div>

      <div className="flex flex-col flex-1 min-h-0 px-4 pb-3">
        <div
          className="flex flex-1 min-h-0 rounded-xl border overflow-hidden"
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
              className="shrink-0 border-b"
              style={{
                height: RULER_HEIGHT,
                borderColor: colors.border,
                background: colors.panelBackground,
              }}
            />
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
              className="shrink-0 relative border-b"
              style={{
                height: RULER_HEIGHT,
                borderColor: colors.border,
                background: colors.panelBackground,
              }}
            >
              {ticks.map((s) => (
                <div
                  key={s}
                  className="absolute top-0 bottom-0 flex items-end pb-1 text-[10px]"
                  style={{
                    left: s * pixelsPerSecond - scrollX,
                    color: colors.textSecondary,
                  }}
                >
                  <span
                    className="absolute top-0 bottom-0 w-px"
                    style={{ background: colors.border }}
                    aria-hidden="true"
                  />
                  <span className="pl-1">{s}s</span>
                </div>
              ))}
            </div>

            {/* Lanes */}
            <div
              id="editor-timeline"
              className="flex-1 min-h-0 relative overflow-hidden"
            >
              {edl.tracks.map((track) => {
                const level = getTrackVisualLevel(
                  track,
                  anySolo,
                  edl.selectedTrackId === track.id,
                );
                const style = TRACK_LEVEL_STYLES[level];
                const clips = clipsByTrack.get(track.id) ?? [];
                return (
                  <div
                    key={track.id}
                    data-testid={`editor-lane-${track.id}`}
                    className="relative border-b"
                    style={{
                      height: trackHeight,
                      borderColor: colors.border,
                      boxShadow:
                        edl.selectedTrackId === track.id
                          ? `inset 0 0 0 2px ${colors.focusBorder}`
                          : undefined,
                    }}
                  >
                    {clips.map((clip) => (
                      <ClipView
                        key={clip.id}
                        clip={clip}
                        view={view}
                        levelStyle={style}
                        selected={edl.selectedTrackId === track.id}
                      />
                    ))}
                  </div>
                );
              })}

              {/* Vertical guides: yellow snap guide + white playhead */}
              <div
                data-testid="editor-snap-guide"
                aria-hidden="true"
                className="absolute top-0 bottom-0 w-px z-10 pointer-events-none"
                style={{ left: snapX, background: colors.snapGuide }}
              />
              <div
                data-testid="editor-playhead"
                aria-hidden="true"
                className="absolute top-0 bottom-0 w-0.5 z-20 pointer-events-none"
                style={{ left: playheadX, background: colors.playhead }}
              />
            </div>
          </div>
        </div>

        {/* Horizontal scrollbar */}
        <div
          role="scrollbar"
          aria-label="Timeline horizontal scroll"
          aria-controls="editor-timeline"
          aria-orientation="horizontal"
          aria-valuemin={0}
          aria-valuemax={Math.round(maxScroll)}
          aria-valuenow={Math.min(Math.round(maxScroll), Math.round(scrollX))}
          className="mt-2 h-3 relative rounded-full cursor-pointer shrink-0"
          style={{ background: colors.panelBackground }}
          onPointerDown={(event) => {
            if (maxScroll <= 0) return;
            const rect = event.currentTarget.getBoundingClientRect();
            const ratio = Math.min(
              1,
              Math.max(0, (event.clientX - rect.left) / rect.width),
            );
            onScrollXChange(ratio * maxScroll);
          }}
        >
          <div
            className="absolute top-0 h-3 rounded-full"
            style={{
              left: `${String(thumbLeftPct)}%`,
              width: `${String(thumbWidthPct)}%`,
              background: colors.border,
            }}
          />
        </div>
      </div>
    </div>
  );
}

function TrackPanel({
  track,
  level,
  height,
  onSelect,
  onVolumeChange,
  onToggleMute,
  onToggleSolo,
}: {
  track: Track;
  level: "selected" | "normal" | "muted";
  height: number;
  onSelect: () => void;
  onVolumeChange: (volumeDb: number) => void;
  onToggleMute: () => void;
  onToggleSolo: () => void;
}) {
  const colors = AUDIO_EDITOR_COLORS;
  const style = TRACK_LEVEL_STYLES[level];
  return (
    <div
      data-testid={`editor-track-${track.id}`}
      data-level={level}
      className="px-3 border-b flex flex-col justify-center gap-1.5"
      style={{
        height,
        borderColor: colors.border,
        background: style.panelBackground,
        boxShadow:
          level === "selected"
            ? `inset 2px 0 0 ${colors.focusBorder}`
            : undefined,
      }}
    >
      <div
        className="flex items-center justify-between gap-2"
        style={{ opacity: style.opacity }}
      >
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
          <button
            type="button"
            aria-label={`More actions ${track.name}`}
            className="w-6 h-6 rounded-md flex items-center justify-center transition-colors hover:bg-white/10"
            style={{ color: colors.textSecondary }}
            // shortcut: track context menu content lands in phase 3.
            onClick={() => undefined}
          >
            <MoreHorizontal className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      </div>
      <div
        className="flex items-center gap-2"
        style={{ opacity: style.opacity }}
      >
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
  );
}

function ClipView({
  clip,
  view,
  levelStyle,
  selected,
}: {
  clip: Clip;
  view: TimelineView;
  levelStyle: {
    clipBackground: string;
    clipHeader: string;
    waveform: string;
    opacity: number;
  };
  selected: boolean;
}) {
  const colors = AUDIO_EDITOR_COLORS;
  const left = frameToPixel(clip.startFrame, view);
  const width =
    framesToSeconds(clip.durationFrames, view.sampleRate) *
    view.pixelsPerSecond;
  const bars = useMemo(() => waveformHeights(clip.name), [clip.name]);
  const barStep = 100 / WAVEFORM_BARS;

  return (
    <div
      data-testid={`editor-clip-${clip.id}`}
      className="absolute top-1.5 bottom-1.5 rounded-md overflow-hidden border z-0"
      style={{
        left,
        width,
        background: levelStyle.clipBackground,
        borderColor: selected ? colors.focusBorder : colors.border,
        opacity: levelStyle.opacity,
      }}
    >
      <div
        className="h-[18px] px-1.5 flex items-center text-[11px] font-semibold truncate"
        style={{
          background: levelStyle.clipHeader,
          color: colors.waveformSelected,
        }}
      >
        {clip.name}
      </div>
      <svg
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        className="w-full h-[calc(100%-18px)] block"
        aria-hidden="true"
      >
        {bars.map((height, index) => (
          <rect
            key={index}
            x={index * barStep}
            y={50 - height / 2}
            width={barStep * 0.62}
            height={height}
            fill={levelStyle.waveform}
          />
        ))}
      </svg>
    </div>
  );
}
