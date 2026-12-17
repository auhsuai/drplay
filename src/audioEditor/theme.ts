// Color tokens for the audio editor, tuned from the auda/Audacity 4.0 dark
// theme. Anchor colors were sampled from the live Audacity 4.0 window
// (selected clip body #adabfc, clip header #9996fc, waveform #201f32,
// selected track panel #33383d, focus border #7eb1ff) and cross-checked
// against src/app/configs/dark.cfg (clip_color_2 #9996fc, background_primary
// #2f353b, background_secondary #262b30, background_quaternary #191f24,
// track_header_color #33383d, focus_state_color #7eb1ff). Normal and muted
// shades are darker derivatives of the same lavender palette (3 levels).

export const AUDIO_EDITOR_COLORS = {
  appBackground: "#121212",
  panelBackground: "#1e1e1e",
  waveformBackground: "#191f24",
  clipNormalBackground: "#6c6cb0",
  clipSelectedBackground: "#adabfc",
  waveformNormal: "#24233a",
  waveformSelected: "#201f32",
  clipHeaderNormal: "#595b90",
  clipHeaderSelected: "#9996fc",
  selectionHighlight: "#abe7ff",
  focusBorder: "#7eb1ff",
  playhead: "#ffffff",
  snapGuide: "#fff200",
  volumePurple: "#8d64ff",
  textPrimary: "#f0f5fa",
  textSecondary: "#9aa3ab",
  border: "#33383d",
} as const;

// Waveform background gridlines, matching Audacity 4 dark.cfg
// timeline_gridline_major_color (#FFFFFF19) and minor (#FFFFFF0F).
export const GRIDLINE_STYLE = {
  color: "#ffffff",
  majorAlpha: 0x19 / 255,
  minorAlpha: 0x0f / 255,
  widthPx: 1,
} as const;

// Time-range selection overlay and ruler band, matching Audacity 4's
// selection_highlight_color (#abe7ff) at 0.3 opacity (timelineSelRect and
// TrackItemsContainer selectionRectangle); edges keep the focus border.
export const TIME_SELECTION_STYLE = {
  overlayColor: AUDIO_EDITOR_COLORS.selectionHighlight,
  overlayAlpha: 0.3,
  rulerBandAlpha: 0.3,
  rulerBandTopRatio: 0.5,
  edgeColor: AUDIO_EDITOR_COLORS.focusBorder,
  edgeWidthPx: 1,
} as const;

// Single selected-track outline (panel + waveform row): matches auda's 2px
// focus-state stroke with 6px rounded outer corners.
export const TRACK_SELECTED_BORDER = {
  widthPx: 2,
  radiusPx: 6,
  color: AUDIO_EDITOR_COLORS.focusBorder,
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
    panelBackground: "#33383d",
    opacity: 1,
  },
  normal: {
    clipBackground: AUDIO_EDITOR_COLORS.clipNormalBackground,
    clipHeader: AUDIO_EDITOR_COLORS.clipHeaderNormal,
    waveform: AUDIO_EDITOR_COLORS.waveformNormal,
    panelBackground: "#262b30",
    opacity: 1,
  },
  muted: {
    clipBackground: "#5f5d9e",
    clipHeader: "#47457f",
    waveform: "#14131f",
    panelBackground: "#191f24",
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
