import { describe, expect, it } from "vitest";
import type { Track } from "../../types";
import {
  toPlaybackTrack,
  watchProgressPercent,
  type RecentItem,
} from "./recentView";

const TRACK: Track = {
  id: "t1",
  title: "Song",
  artist: "",
  streamUrl: "",
};

describe("toPlaybackTrack (view-only field strip)", () => {
  it("strips watchPosition and watchDuration alongside viewDate", () => {
    const item: RecentItem = {
      ...TRACK,
      viewDate: 1_700_000_000_000,
      watchPosition: 120,
      watchDuration: 300,
    };
    const played = toPlaybackTrack(item);

    expect("viewDate" in played).toBe(false);
    expect("watchPosition" in played).toBe(false);
    expect("watchDuration" in played).toBe(false);
    expect(played).toEqual(TRACK);
  });

  it("does not mutate the source item", () => {
    const item: RecentItem = {
      ...TRACK,
      watchPosition: 120,
      watchDuration: 300,
    };
    toPlaybackTrack(item);
    expect(item.watchPosition).toBe(120);
    expect(item.watchDuration).toBe(300);
  });
});

describe("watchProgressPercent", () => {
  it("returns the plain ratio as a percentage", () => {
    expect(watchProgressPercent(300, 1200)).toBe(25);
    expect(watchProgressPercent(1200, 1200)).toBe(100);
  });

  it("returns undefined when either value is missing (no 100% without a duration)", () => {
    expect(watchProgressPercent(undefined, 1200)).toBeUndefined();
    expect(watchProgressPercent(300, undefined)).toBeUndefined();
    expect(watchProgressPercent(undefined, undefined)).toBeUndefined();
  });

  it("returns undefined for a zero/negative playhead (no empty bar)", () => {
    expect(watchProgressPercent(0, 1200)).toBeUndefined();
    expect(watchProgressPercent(-5, 1200)).toBeUndefined();
  });

  it("returns undefined for an unknown duration instead of dividing by zero", () => {
    expect(watchProgressPercent(300, 0)).toBeUndefined();
    expect(watchProgressPercent(300, -1)).toBeUndefined();
    expect(watchProgressPercent(300, Number.NaN)).toBeUndefined();
    expect(watchProgressPercent(Number.NaN, 300)).toBeUndefined();
    expect(watchProgressPercent(300, Number.POSITIVE_INFINITY)).toBeUndefined();
  });

  it("clamps a stale position longer than the duration to 100", () => {
    expect(watchProgressPercent(900, 600)).toBe(100);
  });

  it("keeps a tiny fraction visible as a small, positive percentage", () => {
    const pct = watchProgressPercent(1, 3600);
    expect(pct).toBeGreaterThan(0);
    expect(pct).toBeLessThan(1);
  });
});
