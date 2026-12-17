import { isTrackColor, TRACK_COLOR_PALETTE } from "./trackColors";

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
  selectionHighlight: "#ffffff",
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

// White time-range selection wash (like Audacity 4) so the selected span
// lightens every track hue without a blue/purple cast; the ruler band shares
// the same white color/span, and 1px edges stay crisp white. focusBorder stays
// blue for the selected-track outline.
export const TIME_SELECTION_STYLE = {
  overlayColor: AUDIO_EDITOR_COLORS.selectionHighlight,
  overlayAlpha: 0.35,
  rulerBandAlpha: 0.4,
  rulerBandTopRatio: 0.5,
  edgeColor: AUDIO_EDITOR_COLORS.selectionHighlight,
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
  /** Ink for the waveform bars/peaks on clipBackground (always dark). */
  waveform: string;
  /** Ink for the clip header label on clipHeader (adaptive for contrast). */
  headerText: string;
  /** Track-tinted panel background (identifies the track hue). */
  panelBackground: string;
  /** Neutral lane backdrop behind clips; never tinted by track color. */
  laneBackground: string;
  /** Canvas opacity for clip body/header/waveform; muted is baked into hex. */
  opacity: number;
  /** Opacity for panel text/controls; muted dims without losing contrast. */
  panelContentOpacity: number;
}

/** Neutral lane/canvas backgrounds per level, independent of track color. */
const TRACK_LANE_BACKGROUNDS: Record<TrackVisualLevel, string> = {
  selected: "#33383d",
  normal: "#262b30",
  muted: "#191f24",
};

interface TrackShadeSpec {
  lightness: number;
  /** Fraction of the max sRGB-gamut chroma at this OKLCH lightness/hue. */
  chroma: number;
}

interface TrackLevelRecipe {
  clipBackground: TrackShadeSpec;
  clipHeader: TrackShadeSpec;
  panelBackground: TrackShadeSpec;
  panelContentOpacity: number;
}

// OKLCH lightness/chroma recipe per visual level. Hue comes from Track.color,
// so every track keeps its palette hue across all three levels. Lightness gaps
// stay >= ~0.08 on every surface; muted sits lower in both lightness and
// chroma so the three levels read apart side by side, while muted clip bodies
// still keep >= 4.5:1 contrast with the fixed #000000 waveform ink.
const TRACK_LEVEL_RECIPES: Record<TrackVisualLevel, TrackLevelRecipe> = {
  selected: {
    clipBackground: { lightness: 0.8, chroma: 0.98 },
    clipHeader: { lightness: 0.67, chroma: 0.85 },
    panelBackground: { lightness: 0.39, chroma: 0.62 },
    panelContentOpacity: 1,
  },
  normal: {
    clipBackground: { lightness: 0.67, chroma: 0.82 },
    clipHeader: { lightness: 0.52, chroma: 0.74 },
    panelBackground: { lightness: 0.28, chroma: 0.54 },
    panelContentOpacity: 1,
  },
  muted: {
    clipBackground: { lightness: 0.585, chroma: 0.22 },
    clipHeader: { lightness: 0.43, chroma: 0.3 },
    panelBackground: { lightness: 0.195, chroma: 0.34 },
    panelContentOpacity: 0.8,
  },
};

const TRACK_INK_DARK = "#000000";
const TRACK_INK_LIGHT = AUDIO_EDITOR_COLORS.textPrimary;
const MAX_CHROMA_SEARCH = 0.45;
const MAX_CHROMA_ITERATIONS = 32;
const GAMUT_EPSILON = 1e-4;

function hexToRgb(hex: string): [number, number, number] {
  const value = parseInt(hex.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function srgbToLinear(channel: number): number {
  const value = channel / 255;
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function linearToSrgb(value: number): number {
  return value <= 0.0031308
    ? 12.92 * value
    : 1.055 * value ** (1 / 2.4) - 0.055;
}

function hexToOklchHue(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((channel) => srgbToLinear(channel)) as [
    number,
    number,
    number,
  ];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bStar = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return ((Math.atan2(bStar, a) * 180) / Math.PI + 360) % 360;
}

function oklchToLinearRgb(
  lightness: number,
  chroma: number,
  hue: number,
): [number, number, number] {
  const rad = (hue * Math.PI) / 180;
  const a = chroma * Math.cos(rad);
  const b = chroma * Math.sin(rad);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

function isInSrgbGamut(rgb: readonly [number, number, number]): boolean {
  return rgb.every(
    (channel) => channel >= -GAMUT_EPSILON && channel <= 1 + GAMUT_EPSILON,
  );
}

function maxChromaAt(lightness: number, hue: number): number {
  let low = 0;
  let high = MAX_CHROMA_SEARCH;
  for (let i = 0; i < MAX_CHROMA_ITERATIONS; i++) {
    const mid = (low + high) / 2;
    if (isInSrgbGamut(oklchToLinearRgb(lightness, mid, hue))) {
      low = mid;
    } else {
      high = mid;
    }
  }
  return low;
}

function shadeFromHue(hue: number, spec: TrackShadeSpec): string {
  const chroma = maxChromaAt(spec.lightness, hue) * spec.chroma;
  const rgb = oklchToLinearRgb(spec.lightness, chroma, hue).map((channel) =>
    linearToSrgb(Math.min(1, Math.max(0, channel))),
  );
  return `#${rgb
    .map((channel) =>
      Math.round(channel * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((channel) => srgbToLinear(channel)) as [
    number,
    number,
    number,
  ];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function pickInk(surface: string): string {
  return contrastRatio(TRACK_INK_DARK, surface) >=
    contrastRatio(TRACK_INK_LIGHT, surface)
    ? TRACK_INK_DARK
    : TRACK_INK_LIGHT;
}

const trackLevelStyleCache = new Map<string, TrackLevelStyle>();

export function getTrackLevelStyle(
  trackColor: string | undefined,
  level: TrackVisualLevel,
): TrackLevelStyle {
  const safeColor = isTrackColor(trackColor)
    ? trackColor.toLowerCase()
    : TRACK_COLOR_PALETTE[0];
  const cacheKey = `${safeColor}|${level}`;
  const cached = trackLevelStyleCache.get(cacheKey);
  if (cached) return cached;
  const hue = hexToOklchHue(safeColor);
  const recipe = TRACK_LEVEL_RECIPES[level];
  const clipBackground = shadeFromHue(hue, recipe.clipBackground);
  const clipHeader = shadeFromHue(hue, recipe.clipHeader);
  const panelBackground = shadeFromHue(hue, recipe.panelBackground);
  const style: TrackLevelStyle = {
    clipBackground,
    clipHeader,
    waveform: TRACK_INK_DARK,
    headerText: pickInk(clipHeader),
    panelBackground,
    laneBackground: TRACK_LANE_BACKGROUNDS[level],
    opacity: 1,
    panelContentOpacity: recipe.panelContentOpacity,
  };
  trackLevelStyleCache.set(cacheKey, style);
  return style;
}

/** Default-palette styles kept for callers that only need level tokens. */
export const TRACK_LEVEL_STYLES: Record<TrackVisualLevel, TrackLevelStyle> = {
  selected: getTrackLevelStyle(TRACK_COLOR_PALETTE[0], "selected"),
  normal: getTrackLevelStyle(TRACK_COLOR_PALETTE[0], "normal"),
  muted: getTrackLevelStyle(TRACK_COLOR_PALETTE[0], "muted"),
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
