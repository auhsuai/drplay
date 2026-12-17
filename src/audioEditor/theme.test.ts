import { describe, expect, it } from "vitest";
import {
  AUDIO_EDITOR_COLORS,
  GRIDLINE_STYLE,
  TIME_SELECTION_STYLE,
  TRACK_LEVEL_STYLES,
  TRACK_SELECTED_BORDER,
  getTrackVisualLevel,
  isTrackAudible,
} from "./theme";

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

  it("selected bright, normal medium, muted dim in all three channels", () => {
    for (const key of [
      "clipBackground",
      "clipHeader",
      "waveform",
      "panelBackground",
    ] as const) {
      expect(TRACK_LEVEL_STYLES.selected[key]).not.toBe(
        TRACK_LEVEL_STYLES.normal[key],
      );
      expect(TRACK_LEVEL_STYLES.normal[key]).not.toBe(
        TRACK_LEVEL_STYLES.muted[key],
      );
    }
    expect(TRACK_LEVEL_STYLES.muted.opacity).toBeLessThan(1);
    expect(TRACK_LEVEL_STYLES.selected.opacity).toBe(1);
  });

  it("uses auda lavender for selected clips with dark waveform and 3 brightness levels", () => {
    expect(TRACK_LEVEL_STYLES.selected).toMatchObject({
      clipBackground: "#adabfc",
      clipHeader: "#9996fc",
      waveform: "#201f32",
      panelBackground: "#33383d",
      opacity: 1,
    });
    expect(TRACK_LEVEL_STYLES.normal).toMatchObject({
      clipBackground: "#6c6cb0",
      clipHeader: "#595b90",
      waveform: "#24233a",
      panelBackground: "#262b30",
      opacity: 1,
    });
    expect(TRACK_LEVEL_STYLES.muted).toMatchObject({
      clipBackground: "#5f5d9e",
      clipHeader: "#47457f",
      waveform: "#14131f",
      panelBackground: "#191f24",
    });
    const luminance = (hex: string): number => {
      const channels = [1, 3, 5].map((i) => {
        const value = parseInt(hex.slice(i, i + 2), 16) / 255;
        return value <= 0.03928
          ? value / 12.92
          : ((value + 0.055) / 1.055) ** 2.4;
      });
      return (
        0.2126 * (channels[0] ?? 0) +
        0.7152 * (channels[1] ?? 0) +
        0.0722 * (channels[2] ?? 0)
      );
    };
    const contrast = (a: string, b: string): number => {
      const la = luminance(a);
      const lb = luminance(b);
      return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
    };
    expect(
      luminance(TRACK_LEVEL_STYLES.selected.clipBackground),
    ).toBeGreaterThan(luminance(TRACK_LEVEL_STYLES.normal.clipBackground));
    expect(luminance(TRACK_LEVEL_STYLES.normal.clipBackground)).toBeGreaterThan(
      luminance(TRACK_LEVEL_STYLES.muted.clipBackground),
    );
    expect(
      luminance(TRACK_LEVEL_STYLES.selected.panelBackground),
    ).toBeGreaterThan(luminance(TRACK_LEVEL_STYLES.normal.panelBackground));
    expect(
      luminance(TRACK_LEVEL_STYLES.normal.panelBackground),
    ).toBeGreaterThan(luminance(TRACK_LEVEL_STYLES.muted.panelBackground));
    expect(
      contrast(
        TRACK_LEVEL_STYLES.selected.clipBackground,
        TRACK_LEVEL_STYLES.selected.waveform,
      ),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrast(
        TRACK_LEVEL_STYLES.normal.clipBackground,
        TRACK_LEVEL_STYLES.normal.waveform,
      ),
    ).toBeGreaterThanOrEqual(3);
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
  it("uses the auda selection highlight color at 30% opacity for overlay and ruler band", () => {
    expect(TIME_SELECTION_STYLE).toMatchObject({
      overlayColor: "#abe7ff",
      overlayAlpha: 0.3,
      rulerBandAlpha: 0.3,
      rulerBandTopRatio: 0.5,
      edgeColor: "#7eb1ff",
    });
    expect(AUDIO_EDITOR_COLORS.selectionHighlight).toBe("#abe7ff");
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
