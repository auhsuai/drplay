import { describe, expect, it } from "vitest";
import {
  AUDIO_EDITOR_COLORS,
  TRACK_LEVEL_STYLES,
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
    expect(AUDIO_EDITOR_COLORS.waveformSelected).toBe("#0a0a0a");
    expect(AUDIO_EDITOR_COLORS.playhead).toBe("#ffffff");
  });
});
