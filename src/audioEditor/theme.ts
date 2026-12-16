// Color tokens for the audio editor, tuned from the auda/Audacity 4 dark
// theme (dark.cfg clip/focus/snap colors) plus the measured dark surface
// values (#121212 app, #1e1e1e panel, ~#0f0f0f waveform, cream selected clip).

export const AUDIO_EDITOR_COLORS = {
  appBackground: "#121212",
  panelBackground: "#1e1e1e",
  waveformBackground: "#0f0f0f",
  clipNormalBackground: "#c9a44f",
  clipSelectedBackground: "#f2d27f",
  waveformNormal: "#241d10",
  waveformSelected: "#0a0a0a",
  clipHeaderNormal: "#a8873f",
  clipHeaderSelected: "#e3b94f",
  focusBorder: "#7eb1ff",
  playhead: "#ffffff",
  snapGuide: "#fff200",
  volumePurple: "#8d64ff",
  textPrimary: "#f0f5fa",
  textSecondary: "#9aa3ab",
  border: "#33383d",
} as const;

export type TrackVisualLevel = "selected" | "normal" | "muted";

export interface TrackLevelStyle {
  clipBackground: string;
  clipHeader: string;
  waveform: string;
  panelBackground: string;
  opacity: number;
}

export const TRACK_LEVEL_STYLES: Record<TrackVisualLevel, TrackLevelStyle> = {
  selected: {
    clipBackground: AUDIO_EDITOR_COLORS.clipSelectedBackground,
    clipHeader: AUDIO_EDITOR_COLORS.clipHeaderSelected,
    waveform: AUDIO_EDITOR_COLORS.waveformSelected,
    panelBackground: "#28261f",
    opacity: 1,
  },
  normal: {
    clipBackground: AUDIO_EDITOR_COLORS.clipNormalBackground,
    clipHeader: AUDIO_EDITOR_COLORS.clipHeaderNormal,
    waveform: AUDIO_EDITOR_COLORS.waveformNormal,
    panelBackground: AUDIO_EDITOR_COLORS.panelBackground,
    opacity: 1,
  },
  muted: {
    clipBackground: "#5f5333",
    clipHeader: "#4d442b",
    waveform: "#6b6452",
    panelBackground: "#181818",
    opacity: 0.42,
  },
};

export function isTrackAudible(
  track: { muted: boolean; solo: boolean },
  anySolo: boolean,
): boolean {
  if (track.muted) return false;
  if (anySolo && !track.solo) return false;
  return true;
}

export function getTrackVisualLevel(
  track: { muted: boolean; solo: boolean },
  anySolo: boolean,
  isSelected: boolean,
): TrackVisualLevel {
  if (!isTrackAudible(track, anySolo)) return "muted";
  return isSelected ? "selected" : "normal";
}
