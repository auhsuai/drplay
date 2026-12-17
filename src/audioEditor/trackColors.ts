// Categorical track palette, red through violet. Every color is an sRGB hex
// at OKLCH L = 0.72 (constant perceived lightness) with chroma at the sRGB
// gamut edge, so all 7 stay similarly bright on the dark editor panels.
export const TRACK_COLOR_PALETTE = [
  "#ff726b", // đỏ      OKLCH 0.721 0.174 25°
  "#f68001", // cam     OKLCH 0.720 0.178 55°
  "#c2a205", // vàng    OKLCH 0.720 0.147 95°
  "#02c55c", // lục     OKLCH 0.720 0.197 150°
  "#3cacff", // lam     OKLCH 0.719 0.156 245°
  "#9398ff", // chàm    OKLCH 0.720 0.149 280°
  "#ca7bff", // tím     OKLCH 0.720 0.197 310°
] as const;

export const TRACK_COLOR_PATTERN = /^#[0-9a-f]{6}$/i;

export function isTrackColor(value: unknown): value is string {
  return typeof value === "string" && TRACK_COLOR_PATTERN.test(value);
}

export function trackColorForIndex(index: number): string {
  const safeIndex = Number.isFinite(index) ? Math.trunc(index) : 0;
  const length = TRACK_COLOR_PALETTE.length;
  const slot = ((safeIndex % length) + length) % length;
  const palette: readonly string[] = TRACK_COLOR_PALETTE;
  return palette[slot] ?? TRACK_COLOR_PALETTE[0];
}

export function resolveTrackColor(value: unknown, index: number): string {
  return isTrackColor(value) ? value : trackColorForIndex(index);
}

/**
 * Clip color keeps its source-track color; legacy/invalid clips fall back to
 * the containing track's (resolved) color, then to palette order by clip index.
 */
export function resolveClipColor(
  value: unknown,
  ownerTrackColor: unknown,
  fallbackIndex: number,
): string {
  if (isTrackColor(value)) return value;
  if (isTrackColor(ownerTrackColor)) return ownerTrackColor;
  return trackColorForIndex(fallbackIndex);
}

/**
 * Pick the least-recently-used palette color for a track inserted at
 * `insertIndex`, skipping the colors of the tracks before and after it.
 * Unused colors win in palette order; once all 7 are used the color whose last
 * occurrence is earliest in `tracks` wins (so appending wraps every 7 tracks).
 */
export function pickTrackColor(
  tracks: readonly { color?: unknown }[],
  insertIndex: number,
): string {
  const index = Number.isFinite(insertIndex)
    ? Math.min(Math.max(0, Math.trunc(insertIndex)), tracks.length)
    : tracks.length;
  const blocked = new Set<string>();
  for (const neighbor of [tracks[index - 1], tracks[index]]) {
    if (neighbor && isTrackColor(neighbor.color)) {
      blocked.add(neighbor.color.toLowerCase());
    }
  }
  const palette: readonly string[] = TRACK_COLOR_PALETTE;
  let best: string = TRACK_COLOR_PALETTE[0];
  let bestLast = Number.POSITIVE_INFINITY;
  for (const color of palette) {
    if (blocked.has(color.toLowerCase())) continue;
    let last = -1;
    for (let i = tracks.length - 1; i >= 0; i--) {
      const candidate = tracks[i]?.color;
      if (
        isTrackColor(candidate) &&
        candidate.toLowerCase() === color.toLowerCase()
      ) {
        last = i;
        break;
      }
    }
    if (last < bestLast) {
      best = color;
      bestLast = last;
    }
  }
  return best;
}
