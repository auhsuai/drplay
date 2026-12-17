import { describe, expect, it } from "vitest";
import {
  AUDIO_EDITOR_COLORS,
  GRIDLINE_STYLE,
  TIME_SELECTION_STYLE,
  TRACK_LEVEL_STYLES,
  TRACK_SELECTED_BORDER,
  getTrackLevelStyle,
  getTrackVisualLevel,
  isTrackAudible,
  type TrackLevelStyle,
  type TrackVisualLevel,
} from "./theme";
import { TRACK_COLOR_PALETTE } from "./trackColors";

const LEVELS: readonly TrackVisualLevel[] = ["selected", "normal", "muted"];

function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function srgbToLinear(value: number): number {
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((v) => srgbToLinear(v / 255)) as [
    number,
    number,
    number,
  ];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function blendHex(fg: string, bg: string, alpha: number): string {
  const f = hexToRgb(fg);
  const b = hexToRgb(bg);
  return `#${f
    .map((v, i) =>
      Math.round(v * alpha + (b[i] ?? 0) * (1 - alpha))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

function oklch(hex: string): { L: number; C: number; h: number } {
  const [r, g, b] = hexToRgb(hex).map((v) => srgbToLinear(v / 255)) as [
    number,
    number,
    number,
  ];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bStar = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const h = ((Math.atan2(bStar, a) * 180) / Math.PI + 360) % 360;
  return { L, C: Math.hypot(a, bStar), h };
}

function hueDistance(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

function maxChannelDiff(a: string, b: string): number {
  const ca = hexToRgb(a);
  const cb = hexToRgb(b);
  return Math.max(
    Math.abs(ca[0] - cb[0]),
    Math.abs(ca[1] - cb[1]),
    Math.abs(ca[2] - cb[2]),
  );
}

const NEUTRAL_LANES: Record<TrackVisualLevel, string> = {
  selected: "#33383d",
  normal: "#262b30",
  muted: "#191f24",
};

describe("audio editor track levels", () => {
  it("mute beats solo on the same track", () => {
    expect(isTrackAudible({ muted: true, solo: true }, true)).toBe(false);
    expect(getTrackVisualLevel({ muted: true, solo: true }, true, true)).toBe(
      "muted",
    );
  });

  it("any solo mutes non-solo tracks and lights solo tracks", () => {
    const anySolo = true;
    expect(isTrackAudible({ muted: false, solo: false }, anySolo)).toBe(false);
    expect(isTrackAudible({ muted: false, solo: true }, anySolo)).toBe(true);
    expect(
      getTrackVisualLevel({ muted: false, solo: false }, anySolo, true),
    ).toBe("muted");
    expect(
      getTrackVisualLevel({ muted: false, solo: true }, anySolo, false),
    ).toBe("normal");
    expect(
      getTrackVisualLevel({ muted: false, solo: true }, anySolo, true),
    ).toBe("selected");
  });

  it("multiple solo tracks stay lit", () => {
    expect(isTrackAudible({ muted: false, solo: true }, true)).toBe(true);
    expect(isTrackAudible({ muted: false, solo: true }, true)).toBe(true);
  });

  it("varies clip, header and panel colors per track and level", () => {
    const clips = new Set<string>();
    const headers = new Set<string>();
    const panels = new Set<string>();
    for (const color of TRACK_COLOR_PALETTE) {
      for (const level of LEVELS) {
        const style = getTrackLevelStyle(color, level);
        for (const hex of [
          style.clipBackground,
          style.clipHeader,
          style.waveform,
          style.headerText,
          style.panelBackground,
          style.laneBackground,
        ]) {
          expect(hex).toMatch(/^#[0-9a-f]{6}$/);
        }
        expect(style.opacity).toBe(1);
        expect(style.laneBackground).toBe(NEUTRAL_LANES[level]);
        expect(style.panelBackground).not.toBe(style.laneBackground);
        expect(
          maxChannelDiff(style.panelBackground, style.laneBackground),
        ).toBeGreaterThanOrEqual(8);
        clips.add(style.clipBackground);
        headers.add(style.clipHeader);
        panels.add(style.panelBackground);
      }
      for (const key of [
        "clipBackground",
        "clipHeader",
        "panelBackground",
      ] as const) {
        const values = LEVELS.map(
          (level) => getTrackLevelStyle(color, level)[key],
        );
        expect(new Set(values).size).toBe(3);
      }
    }
    expect(clips.size).toBe(21);
    expect(headers.size).toBe(21);
    expect(panels.size).toBe(21);
  });

  it("preserves each track hue while separating lightness across the 3 levels", () => {
    for (const color of TRACK_COLOR_PALETTE) {
      const baseHue = oklch(color).h;
      const styles = LEVELS.map((level) =>
        getTrackLevelStyle(color, level),
      ) as [TrackLevelStyle, TrackLevelStyle, TrackLevelStyle];
      for (const style of styles) {
        for (const surface of [
          style.clipBackground,
          style.clipHeader,
          style.panelBackground,
        ]) {
          expect(hueDistance(oklch(surface).h, baseHue)).toBeLessThanOrEqual(5);
        }
      }
      const [selected, normal, muted] = styles;
      const clipL = styles.map((style) => oklch(style.clipBackground).L);
      const headerL = styles.map((style) => oklch(style.clipHeader).L);
      const panelL = styles.map((style) => oklch(style.panelBackground).L);
      expect(oklch(selected.clipBackground).L).toBeGreaterThan(
        oklch(normal.clipBackground).L,
      );
      expect(oklch(normal.clipBackground).L).toBeGreaterThan(
        oklch(muted.clipBackground).L,
      );
      expect((clipL[0] ?? 0) - (clipL[1] ?? 0)).toBeGreaterThanOrEqual(0.1);
      expect((clipL[1] ?? 0) - (clipL[2] ?? 0)).toBeGreaterThanOrEqual(0.08);
      expect(oklch(selected.clipHeader).L).toBeGreaterThan(
        oklch(normal.clipHeader).L,
      );
      expect(oklch(normal.clipHeader).L).toBeGreaterThan(
        oklch(muted.clipHeader).L,
      );
      expect((headerL[0] ?? 0) - (headerL[1] ?? 0)).toBeGreaterThanOrEqual(
        0.12,
      );
      expect((headerL[1] ?? 0) - (headerL[2] ?? 0)).toBeGreaterThanOrEqual(
        0.07,
      );
      expect(oklch(selected.panelBackground).L).toBeGreaterThan(
        oklch(normal.panelBackground).L,
      );
      expect(oklch(normal.panelBackground).L).toBeGreaterThan(
        oklch(muted.panelBackground).L,
      );
      expect((panelL[0] ?? 0) - (panelL[1] ?? 0)).toBeGreaterThanOrEqual(0.09);
      expect((panelL[1] ?? 0) - (panelL[2] ?? 0)).toBeGreaterThanOrEqual(0.08);
    }
  });

  it("desaturates muted clips and headers clearly below normal while keeping the hue", () => {
    for (const color of TRACK_COLOR_PALETTE) {
      const normal = getTrackLevelStyle(color, "normal");
      const muted = getTrackLevelStyle(color, "muted");
      const normalClip = oklch(normal.clipBackground);
      const mutedClip = oklch(muted.clipBackground);
      const normalHeader = oklch(normal.clipHeader);
      const mutedHeader = oklch(muted.clipHeader);
      expect(mutedClip.C).toBeLessThan(normalClip.C);
      expect(mutedClip.C / normalClip.C).toBeLessThanOrEqual(0.4);
      expect(mutedHeader.C).toBeLessThan(normalHeader.C);
      expect(mutedHeader.C / normalHeader.C).toBeLessThanOrEqual(0.45);
      expect(hueDistance(mutedClip.h, normalClip.h)).toBeLessThanOrEqual(5);
      expect(hueDistance(mutedHeader.h, normalHeader.h)).toBeLessThanOrEqual(5);
    }
  });

  it("keeps waveform, header label and panel text readable across all 21 combinations", () => {
    for (const color of TRACK_COLOR_PALETTE) {
      for (const level of LEVELS) {
        const style = getTrackLevelStyle(color, level);
        expect(style.opacity).toBe(1);
        expect(style.waveform).toBe("#000000");
        expect(style.laneBackground).toBe(NEUTRAL_LANES[level]);
        expect(
          contrast(style.waveform, style.clipBackground),
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrast(style.headerText, style.clipHeader),
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrast(style.clipHeader, style.clipBackground),
        ).toBeGreaterThanOrEqual(1.3);
        const panel = style.panelBackground;
        const primary = blendHex(
          AUDIO_EDITOR_COLORS.textPrimary,
          panel,
          style.panelContentOpacity,
        );
        const secondary = blendHex(
          AUDIO_EDITOR_COLORS.textSecondary,
          panel,
          style.panelContentOpacity,
        );
        expect(contrast(primary, panel)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(secondary, panel)).toBeGreaterThanOrEqual(3);
        if (level === "muted") {
          expect(style.panelContentOpacity).toBeLessThan(1);
          expect(style.panelContentOpacity).toBeGreaterThanOrEqual(0.7);
        } else {
          expect(style.panelContentOpacity).toBe(1);
        }
      }
    }
  });

  it("keeps TRACK_LEVEL_STYLES in sync with the default palette and falls back on invalid colors", () => {
    for (const level of LEVELS) {
      expect(TRACK_LEVEL_STYLES[level]).toEqual(
        getTrackLevelStyle(TRACK_COLOR_PALETTE[0], level),
      );
      expect(getTrackLevelStyle("not-a-color", level)).toEqual(
        getTrackLevelStyle(TRACK_COLOR_PALETTE[0], level),
      );
      expect(getTrackLevelStyle(undefined, level)).toEqual(
        getTrackLevelStyle(TRACK_COLOR_PALETTE[0], level),
      );
    }
  });
});

describe("audio editor gridline style", () => {
  it("uses auda faint white major/minor gridline alphas", () => {
    expect(GRIDLINE_STYLE).toEqual({
      color: "#ffffff",
      majorAlpha: 25 / 255,
      minorAlpha: 15 / 255,
      widthPx: 1,
    });
  });
});

describe("audio editor time selection style", () => {
  it("uses a pure white selection overlay, ruler band and edges without blue cast", () => {
    expect(TIME_SELECTION_STYLE).toMatchObject({
      overlayColor: "#ffffff",
      overlayAlpha: 0.35,
      rulerBandAlpha: 0.4,
      rulerBandTopRatio: 0.5,
      edgeColor: "#ffffff",
      edgeWidthPx: 1,
    });
    expect(AUDIO_EDITOR_COLORS.selectionHighlight).toBe("#ffffff");
    expect(TIME_SELECTION_STYLE.overlayColor).toBe(
      AUDIO_EDITOR_COLORS.selectionHighlight,
    );
    expect(TIME_SELECTION_STYLE.edgeColor).toBe(
      TIME_SELECTION_STYLE.overlayColor,
    );
    expect(TIME_SELECTION_STYLE.edgeColor).not.toBe(
      AUDIO_EDITOR_COLORS.focusBorder,
    );
    const channels = [1, 3, 5].map((i) =>
      parseInt(TIME_SELECTION_STYLE.overlayColor.slice(i, i + 2), 16),
    );
    expect(channels).toEqual([255, 255, 255]);
    expect(TIME_SELECTION_STYLE.overlayAlpha).toBeGreaterThanOrEqual(0.3);
    expect(TIME_SELECTION_STYLE.rulerBandAlpha).toBeGreaterThanOrEqual(0.3);
    expect(AUDIO_EDITOR_COLORS.focusBorder).toBe("#7eb1ff");
  });

  it("brightens every track clip toward white with a neutral overlay blend", () => {
    for (const color of TRACK_COLOR_PALETTE) {
      for (const level of LEVELS) {
        const style = getTrackLevelStyle(color, level);
        const composited = blendHex(
          TIME_SELECTION_STYLE.overlayColor,
          style.clipBackground,
          TIME_SELECTION_STYLE.overlayAlpha,
        );
        expect(luminance(composited)).toBeGreaterThan(
          luminance(style.clipBackground) + 0.09,
        );
        const bg = hexToRgb(style.clipBackground);
        const out = hexToRgb(composited);
        for (let channel = 0; channel < 3; channel++) {
          expect(out[channel]).toBe(
            Math.round(
              (bg[channel] ?? 0) * (1 - TIME_SELECTION_STYLE.overlayAlpha) +
                255 * TIME_SELECTION_STYLE.overlayAlpha,
            ),
          );
        }
      }
    }
  });
});

describe("audio editor selected track border", () => {
  it("matches the auda 2px rounded focus border color", () => {
    expect(TRACK_SELECTED_BORDER).toEqual({
      widthPx: 2,
      radiusPx: 6,
      color: "#7eb1ff",
    });
    expect(TRACK_SELECTED_BORDER.color).toBe(AUDIO_EDITOR_COLORS.focusBorder);
  });
});

describe("audio editor color tokens", () => {
  it("defines every required token as a hex color", () => {
    const required = [
      "appBackground",
      "panelBackground",
      "waveformBackground",
      "clipNormalBackground",
      "clipSelectedBackground",
      "waveformNormal",
      "waveformSelected",
      "clipHeaderNormal",
      "clipHeaderSelected",
      "focusBorder",
      "playhead",
      "snapGuide",
      "volumePurple",
      "textPrimary",
      "textSecondary",
      "border",
    ] as const;
    for (const key of required) {
      expect(AUDIO_EDITOR_COLORS[key]).toMatch(/^#[0-9a-f]{6}$/i);
    }
    expect(AUDIO_EDITOR_COLORS).toMatchObject({
      clipSelectedBackground: "#adabfc",
      clipNormalBackground: "#6c6cb0",
      clipHeaderSelected: "#9996fc",
      clipHeaderNormal: "#595b90",
      waveformSelected: "#201f32",
      waveformNormal: "#24233a",
      waveformBackground: "#191f24",
      focusBorder: "#7eb1ff",
    });
    expect(AUDIO_EDITOR_COLORS.playhead).toBe("#ffffff");
  });
});
