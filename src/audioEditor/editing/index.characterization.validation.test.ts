import { S, track, makeClip, edl } from "./characterizationTestUtils";
import { describe, expect, it } from "vitest";
import { assertEdlInvariants, clipPitch, clipSpeedPercent, clipStretch, editCommand, formatSpeedPercentValue, selectClipRange, setClipSelection, toggleClipSelection, validateEdl } from "./index";



describe("validation and command guards", () => {
  it("falls back for invalid stretch/pitch inputs and formats speed values", () => {
    expect(clipStretch({})).toBe(1);
    expect(clipStretch({ stretch: 0 })).toBe(1);
    expect(clipStretch({ stretch: Number.NaN })).toBe(1);
    expect(clipPitch({})).toBe(0);
    expect(clipPitch({ pitchSemitones: Number.NaN })).toBe(0);
    expect(clipSpeedPercent({ stretch: 2 })).toBe(50);
    expect(formatSpeedPercentValue(Number.NaN)).toBe("100");
    expect(formatSpeedPercentValue(Infinity)).toBe("100");
    expect(formatSpeedPercentValue(50.12345)).toBe("50.123");
  });

  it("reports every validateEdl error branch and asserts invariants", () => {
    const duplicateTracks = validateEdl(edl([], [track("t1"), track("t1")]));
    expect(duplicateTracks).toContain("duplicate track id t1");

    const duplicateClips = validateEdl(
      edl([makeClip("a", "t1", 0, 1), makeClip("a", "t1", 2, 1)]),
    );
    expect(duplicateClips).toContain("duplicate clip id a");

    const invalidFields = validateEdl(
      edl([
        makeClip("neg-start", "t1", 0, 1, { startFrame: -1n }),
        makeClip("bad-stretch", "t1", 0, 1, { stretch: 0 }),
        makeClip("bad-pitch", "t1", 0, 1, {
          pitchSemitones: Number.NaN,
        }),
        makeClip("bad-formant", "t1", 0, 1, {
          formantCompensation: "yes" as unknown as boolean,
        }),
        makeClip("over-offset", "t1", 0, 1, {
          offsetFrames: S(11),
        }),
      ]),
    );
    expect(invalidFields).toEqual(
      expect.arrayContaining([
        "clip neg-start has negative start",
        "clip bad-stretch has invalid stretch",
        "clip bad-pitch has invalid pitch",
        "clip bad-formant has invalid formant compensation",
        "clip over-offset source offset exceeds source length",
      ]),
    );

    const noStretch = makeClip("no-stretch", "t1", 0, 1);
    delete noStretch.stretch;
    expect(validateEdl(edl([noStretch]))).toEqual([]);

    const equalStarts = validateEdl(
      edl([makeClip("a", "t1", 1, 1), makeClip("b", "t1", 1, 1)]),
    );
    expect(equalStarts.some((message) => message.includes("overlap"))).toBe(
      true,
    );

    expect(() => {
      assertEdlInvariants(edl([makeClip("a", "missing", 0, 1)]));
    }).toThrow(/EDL invariant violation/);
  });

  it("editCommand revert before apply returns the passed EDL", () => {
    const base = edl([]);
    const command = editCommand("noop", "No-op", (state) => state);
    expect(command.revert(base)).toBe(base);
  });
});

describe("selection helpers", () => {
  const base = edl([
    makeClip("a", "t1", 0, 1),
    makeClip("b", "t1", 1, 1),
    makeClip("c", "t2", 0, 1),
  ]);

  it("setClipSelection filters ids and resolves the owning track", () => {
    const picked = setClipSelection(base, ["c", "missing", "c"]);
    expect(picked.selectedClipIds).toEqual(["c"]);
    expect(picked.selectedTrackId).toBe("t2");

    const explicitNull = setClipSelection(base, ["c"], null);
    expect(explicitNull.selectedTrackId).toBeNull();
    expect(explicitNull.selectedClipIds).toEqual(["c"]);

    const explicitTrack = setClipSelection(base, ["c"], "t1");
    expect(explicitTrack.selectedTrackId).toBe("t1");

    const none = setClipSelection(base, ["missing"]);
    expect(none.selectedClipIds).toEqual([]);
    expect(none.selectedTrackId).toBe("t1");
  });

  it("toggleClipSelection adds/removes clips and ignores unknown ids", () => {
    const added = toggleClipSelection(base, "c");
    expect(added.selectedClipIds).toEqual(["c"]);
    expect(added.selectedTrackId).toBe("t2");

    const removed = toggleClipSelection(added, "c");
    expect(removed.selectedClipIds).toEqual([]);
    expect(removed.selectedTrackId).toBe("t2");

    expect(toggleClipSelection(base, "missing")).toBe(base);
  });

  it("selectClipRange handles missing endpoints, equal starts and existing picks", () => {
    const withEqualStarts = edl([
      makeClip("c", "t1", 1, 1),
      makeClip("b", "t1", 0, 1, { startFrame: 0n }),
      makeClip("a", "t1", 0, 1, { startFrame: 0n }),
    ]);
    expect(selectClipRange(withEqualStarts, "t1", "a", "c", ["a"])).toEqual([
      "a",
      "c",
    ]);
    const missing = selectClipRange(base, "t1", "a", "missing", ["c"]);
    expect(missing).toEqual(["c"]);
    expect(missing).not.toBe(base.selectedClipIds);
  });
});
