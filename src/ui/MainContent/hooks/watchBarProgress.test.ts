import { describe, expect, it } from "vitest";
import type { WatchPosition } from "../../../utils/history";
import {
  buildWatchBarProgress,
  type WatchBarEntry,
  type WatchBarGates,
} from "./watchBarProgress";

// Pure gate math: which cards get a bar, and at what percentage. The read
// itself (bulk IDB query) is covered by history/hook tests.
const ALL_GATES: WatchBarGates = {
  audioVisible: true,
  videoVisible: true,
  locationVisible: true,
};

const ENTRIES: WatchBarEntry[] = [
  { id: "audio-1", name: "song.mp3" },
  { id: "video-1", name: "movie.mp4" },
  { id: "audio-2", name: "other.flac" },
];

function positions(entries: Record<string, WatchPosition>) {
  return new Map(Object.entries(entries));
}

const POSITIONS = positions({
  "audio-1": { watchPosition: 30, watchDuration: 120 },
  "video-1": { watchPosition: 60, watchDuration: 120 },
  "audio-2": { watchPosition: 90, watchDuration: 120 },
});

describe("buildWatchBarProgress gates", () => {
  it("location off: no card gets a bar, whatever the media toggles say", () => {
    const result = buildWatchBarProgress(ENTRIES, POSITIONS, {
      ...ALL_GATES,
      locationVisible: false,
    });

    expect(result.size).toBe(0);
  });

  it("audio off: audio cards lose the bar, video keeps it", () => {
    const result = buildWatchBarProgress(ENTRIES, POSITIONS, {
      ...ALL_GATES,
      audioVisible: false,
    });

    expect(result.has("audio-1")).toBe(false);
    expect(result.has("audio-2")).toBe(false);
    expect(result.get("video-1")).toBe(50);
  });

  it("video off: video cards lose the bar, audio keeps it", () => {
    const result = buildWatchBarProgress(ENTRIES, POSITIONS, {
      ...ALL_GATES,
      videoVisible: false,
    });

    expect(result.has("video-1")).toBe(false);
    expect(result.get("audio-1")).toBe(25);
    expect(result.get("audio-2")).toBe(75);
  });

  it("both media off: nothing gets a bar", () => {
    const result = buildWatchBarProgress(ENTRIES, POSITIONS, {
      ...ALL_GATES,
      audioVisible: false,
      videoVisible: false,
    });

    expect(result.size).toBe(0);
  });
});

describe("buildWatchBarProgress percentages", () => {
  it("uses watchProgressPercent (position / duration * 100)", () => {
    const result = buildWatchBarProgress(ENTRIES, POSITIONS, ALL_GATES);

    expect(result.get("audio-1")).toBe(25);
    expect(result.get("video-1")).toBe(50);
    expect(result.get("audio-2")).toBe(75);
  });

  it("omits entries with no stored position", () => {
    const result = buildWatchBarProgress(
      [{ id: "unknown", name: "nobody.mp3" }],
      POSITIONS,
      ALL_GATES,
    );

    expect(result.size).toBe(0);
  });

  it("omits invalid positions and durations (no bar for a meaningless ratio)", () => {
    const result = buildWatchBarProgress(
      [
        { id: "zero", name: "a.mp3" },
        { id: "nan", name: "b.mp3" },
        { id: "no-duration", name: "c.mp3" },
        { id: "negative", name: "d.mp3" },
      ],
      positions({
        zero: { watchPosition: 0, watchDuration: 120 },
        nan: { watchPosition: Number.NaN, watchDuration: 120 },
        "no-duration": { watchPosition: 30, watchDuration: 0 },
        negative: { watchPosition: -5, watchDuration: 120 },
      }),
      ALL_GATES,
    );

    expect(result.size).toBe(0);
  });

  it("clamps a stale position longer than the current duration to 100%", () => {
    const result = buildWatchBarProgress(
      [{ id: "long", name: "long.mp3" }],
      positions({ long: { watchPosition: 500, watchDuration: 120 } }),
      ALL_GATES,
    );

    expect(result.get("long")).toBe(100);
  });
});
