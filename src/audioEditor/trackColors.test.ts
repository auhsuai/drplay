import { describe, expect, it } from "vitest";
import {
  TRACK_COLOR_PALETTE,
  isTrackColor,
  pickTrackColor,
  resolveTrackColor,
  trackColorForIndex,
} from "./trackColors";

const EXPECTED_PALETTE = [
  "#ff726b", // đỏ
  "#f68001", // cam
  "#c2a205", // vàng
  "#02c55c", // lục
  "#3cacff", // lam
  "#9398ff", // chàm
  "#ca7bff", // tím
] as const;

const DARK_BACKGROUNDS = ["#1e1e1e", "#262b30", "#191f24"] as const;

function rgbChannels(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function linearChannel(value: number): number {
  const v = value / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const [r, g, b] = rgbChannels(hex).map(linearChannel) as [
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

function oklch(hex: string): { L: number; C: number; h: number } {
  const [r, g, b] = rgbChannels(hex).map(linearChannel) as [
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

describe("track color palette", () => {
  it("defines 7 categorical hex colors in red-to-violet order", () => {
    expect(TRACK_COLOR_PALETTE).toEqual(EXPECTED_PALETTE);
    for (const color of TRACK_COLOR_PALETTE) {
      expect(color).toMatch(/^#[0-9a-f]{6}$/);
    }
  });

  it("keeps perceived lightness equal and contrast readable on dark panels", () => {
    const lightness = TRACK_COLOR_PALETTE.map((color) => oklch(color).L);
    expect(Math.max(...lightness) - Math.min(...lightness)).toBeLessThan(0.005);
    const hues = TRACK_COLOR_PALETTE.map((color) => oklch(color).h);
    expect(hues).toEqual([...hues].sort((a, b) => a - b));
    for (const color of TRACK_COLOR_PALETTE) {
      expect(oklch(color).C).toBeGreaterThan(0.14);
      for (const background of DARK_BACKGROUNDS) {
        expect(contrast(color, background)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("recognizes only #rrggbb hex colors", () => {
    expect(isTrackColor("#ff726b")).toBe(true);
    expect(isTrackColor("#FF726B")).toBe(true);
    expect(isTrackColor("ff726b")).toBe(false);
    expect(isTrackColor("#fff")).toBe(false);
    expect(isTrackColor("#ff726bb")).toBe(false);
    expect(isTrackColor("#gggggg")).toBe(false);
    expect(isTrackColor(undefined)).toBe(false);
    expect(isTrackColor(null)).toBe(false);
    expect(isTrackColor(123)).toBe(false);
  });

  it("assigns palette colors by index and wraps every 7 tracks", () => {
    for (let i = 0; i < 9; i++) {
      expect(trackColorForIndex(i)).toBe(
        EXPECTED_PALETTE[i % EXPECTED_PALETTE.length],
      );
    }
    expect(trackColorForIndex(7)).toBe(EXPECTED_PALETTE[0]);
    expect(trackColorForIndex(8)).toBe(EXPECTED_PALETTE[1]);
  });

  it("keeps valid stored colors untouched and falls back by index otherwise", () => {
    expect(resolveTrackColor("#A1b2C3", 4)).toBe("#A1b2C3");
    expect(resolveTrackColor(undefined, 3)).toBe(EXPECTED_PALETTE[3]);
    expect(resolveTrackColor("not-a-color", 5)).toBe(EXPECTED_PALETTE[5]);
    expect(resolveTrackColor("#12345", 1)).toBe(EXPECTED_PALETTE[1]);
  });
});

describe("pickTrackColor", () => {
  it("prefers unused colors in palette order", () => {
    expect(pickTrackColor([], 0)).toBe(EXPECTED_PALETTE[0]);
    expect(pickTrackColor([{ color: EXPECTED_PALETTE[0] }], 1)).toBe(
      EXPECTED_PALETTE[1],
    );
    expect(
      pickTrackColor(
        [
          { color: EXPECTED_PALETTE[0] },
          { color: EXPECTED_PALETTE[1] },
          { color: EXPECTED_PALETTE[2] },
        ],
        3,
      ),
    ).toBe(EXPECTED_PALETTE[3]);
  });

  it("wraps 8th and 9th tracks to red and orange when appending", () => {
    const tracks: Array<{ color: string }> = [];
    for (let i = 0; i < 9; i++) {
      const color = pickTrackColor(tracks, tracks.length);
      tracks.push({ color });
    }
    expect(tracks.map((t) => t.color)).toEqual(
      Array.from({ length: 9 }, (_, i) => EXPECTED_PALETTE[i % 7]),
    );
    for (let i = 1; i < tracks.length; i++) {
      expect(tracks[i]?.color).not.toBe(tracks[i - 1]?.color);
    }
  });

  it("uses least-recently-used color once all 7 colors are in use", () => {
    const tracks = [
      ...EXPECTED_PALETTE.map((color) => ({ color })),
      { color: EXPECTED_PALETTE[0] },
      { color: EXPECTED_PALETTE[1] },
    ];
    // Last occurrences: red 7, orange 8, yellow 2 ... violet 6.
    // Orange is the previous neighbor and blocked, so yellow wins.
    expect(pickTrackColor(tracks, tracks.length)).toBe(EXPECTED_PALETTE[2]);
  });

  it("excludes both neighbors at the insertion point", () => {
    const seven = EXPECTED_PALETTE.map((color) => ({ color }));
    // Insert between red and orange: red (LRU) and orange are blocked.
    expect(pickTrackColor(seven, 1)).toBe(EXPECTED_PALETTE[2]);
    // Insert at the end after violet: violet is blocked, red (LRU) is free.
    expect(pickTrackColor(seven, seven.length)).toBe(EXPECTED_PALETTE[0]);
  });

  it("ignores invalid existing colors and still returns a palette color", () => {
    expect(pickTrackColor([{ color: "bogus" }, { color: undefined }], 1)).toBe(
      EXPECTED_PALETTE[0],
    );
  });
});
