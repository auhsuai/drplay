import type { Track } from "../../../audioEditor/edl";
import {
  AUDIO_EDITOR_COLORS,
  getTrackLevelStyle,
} from "../../../audioEditor/theme";
import { TrackMenu, type TrackFormatBitDepth } from "../TrackMenu";
import { TrackMeter } from "../TrackMeter";

const MIN_DB = -60;
const MAX_DB = 6;

interface TrackMenuCallbacks {
  onRename: (trackId: string) => void;
  onDuplicate: (trackId: string) => void;
  onDelete: (trackId: string) => void;
  onFormat: (trackId: string, bitDepth: TrackFormatBitDepth) => void;
  onRate: (trackId: string, sampleRate: number) => void;
  onResample: (trackId: string) => void;
  onApplySetup: (trackId: string) => void;
}

export function TrackPanel({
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
