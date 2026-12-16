import { describe, expect, it } from "vitest";
import type { Edl } from "../../audioEditor/edl";
import { hitTestClipAt } from "./waveformDrawing";

const edl: Edl = {
  sampleRate: 48000,
  selectedTrackId: "t1",
  selectedClipIds: ["a"],
  tracks: [
    { id: "t1", name: "t1", volumeDb: 0, muted: false, solo: false },
    { id: "t2", name: "t2", volumeDb: 0, muted: false, solo: false },
  ],
  clips: [
    {
      id: "a",
      name: "a",
      sourceName: "a.wav",
      trackId: "t1",
      startFrame: 0n,
      durationFrames: 10000n,
      offsetFrames: 0n,
    },
    {
      id: "b",
      name: "b",
      sourceName: "b.wav",
      trackId: "t2",
      startFrame: 0n,
      durationFrames: 10000n,
      offsetFrames: 0n,
    },
  ],
};

const view = { framesPerPixel: 100, viewStartFrame: 0n };

describe("clip hit testing for header, body and handles", () => {
  it("finds trim handles at the top corners and stretch handles at the bottom corners", () => {
    expect(hitTestClipAt(edl, view, 96, 0, 3, 10, ["a"])?.region).toBe(
      "trim-left",
    );
    expect(hitTestClipAt(edl, view, 96, 0, 97, 10, ["a"])?.region).toBe(
      "trim-right",
    );
    // Bottom of clip lane: clipTop=6, clipHeight=84, bottom=90.
    expect(hitTestClipAt(edl, view, 96, 0, 4, 85, ["a"])?.region).toBe(
      "stretch-left",
    );
    expect(hitTestClipAt(edl, view, 96, 0, 94, 85, ["a"])?.region).toBe(
      "stretch-right",
    );
  });

  it("separates clip header from waveform body and only exposes handles when selected", () => {
    expect(hitTestClipAt(edl, view, 96, 0, 50, 12, ["a"])?.region).toBe(
      "header",
    );
    expect(hitTestClipAt(edl, view, 96, 0, 50, 50, ["a"])?.region).toBe("body");
    // Unselected clip: corners are header/body, not handles.
    expect(hitTestClipAt(edl, view, 96, 0, 3, 10, [])?.region).toBe("header");
    expect(hitTestClipAt(edl, view, 96, 0, 4, 85, [])?.region).toBe("body");
  });

  it("hits clips on lower tracks and returns null outside clips/tracks", () => {
    const hit = hitTestClipAt(edl, view, 96, 0, 50, 96 + 50, ["a"]);
    expect(hit?.clip.id).toBe("b");
    expect(hit?.region).toBe("body");
    expect(hitTestClipAt(edl, view, 96, 0, 150, 50, ["a"])).toBeNull();
    expect(hitTestClipAt(edl, view, 96, 0, 50, 500, ["a"])).toBeNull();
  });
});
