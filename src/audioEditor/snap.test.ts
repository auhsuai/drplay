import { describe, expect, it } from "vitest";
import type { Edl } from "./edl";
import { TRACK_COLOR_PALETTE } from "./trackColors";
import {
  SNAP_THRESHOLD_PX,
  collectSnapCandidates,
  findSnapFrame,
  snapFrameInView,
} from "./snap";

function edlWithClips(): Edl {
  return {
    sampleRate: 48000,
    selectedTrackId: "t1",
    selectedClipIds: [],
    tracks: [
      {
        id: "t1",
        name: "t1",
        volumeDb: 0,
        muted: false,
        solo: false,
        color: TRACK_COLOR_PALETTE[0],
      },
      {
        id: "t2",
        name: "t2",
        volumeDb: 0,
        muted: false,
        solo: false,
        color: TRACK_COLOR_PALETTE[1],
      },
    ],
    clips: [
      {
        id: "a",
        name: "a",
        sourceName: "a.wav",
        trackId: "t1",
        color: TRACK_COLOR_PALETTE[0],
        startFrame: 1000n,
        durationFrames: 5000n,
        offsetFrames: 0n,
      },
      {
        id: "b",
        name: "b",
        sourceName: "b.wav",
        trackId: "t2",
        color: TRACK_COLOR_PALETTE[1],
        startFrame: 20000n,
        durationFrames: 3000n,
        offsetFrames: 0n,
      },
    ],
  };
}

describe("snap candidates and 8px threshold", () => {
  it("collects every clip edge on every track, playhead, and selection bounds", () => {
    const edl = edlWithClips();
    const candidates = collectSnapCandidates(edl, 12345n, {
      startFrame: 3000n,
      endFrame: 7000n,
      trackIds: ["t1"],
    });
    expect(candidates).toEqual(
      expect.arrayContaining([
        1000n,
        6000n,
        20000n,
        23000n,
        12345n,
        3000n,
        7000n,
      ]),
    );
    // Every frame is kept exact (no second rounding).
    expect(candidates).not.toContain(12500n);
  });

  it("snaps to the nearest candidate within the threshold and returns its exact frame", () => {
    const candidates = [1000n, 6000n, 20000n];
    expect(findSnapFrame(5900n, candidates, 100)).toBe(6000n);
    expect(findSnapFrame(5950n, candidates, 100)).toBe(6000n);
    // Outside the threshold: no snap.
    expect(findSnapFrame(5850n, candidates, 100)).toBeNull();
    expect(findSnapFrame(5800n, candidates, 100)).toBeNull();
    // Nearest wins when two candidates are both in range.
    expect(findSnapFrame(3500n, [3400n, 3600n], 200)).toBe(3400n);
  });

  it("converts the 8px threshold to frames at the current zoom", () => {
    expect(SNAP_THRESHOLD_PX).toBe(8);
    // 600 frames/pixel => 8px = 4800 frames.
    expect(snapFrameInView(10001n, [15000n], 600)).toBeNull();
    expect(snapFrameInView(10500n, [15000n], 600)).toBe(15000n);
    // Zoomed in (60 frames/pixel => 480 frames) the same gap no longer snaps.
    expect(snapFrameInView(10500n, [15000n], 60)).toBeNull();
  });
});
