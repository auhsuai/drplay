import { S, format, track, makeClip, edl } from "./characterizationTestUtils";
import { describe, expect, it } from "vitest";
import type { Clip, Edl } from "../edl";
import { applyPitchAndSpeed, changePitch, joinCheck, joinClips, moveClip, setClipSpeedPercent, splitAtFrames, splitClipAtFrame, stretchClipEdge, trimClipEdge } from "./index";



describe("clip operations edge branches", () => {
  it("splitAtFrames ignores empty cuts and splitClipAtFrame limits target and selection", () => {
    const base = edl(
      [
        makeClip("a", "t1", 0, 2),
        makeClip("b", "t1", 3, 2),
        makeClip("c", "t2", 0, 2),
      ],
      undefined,
      { selectedClipIds: ["a", "b"] },
    );
    expect(splitAtFrames(base, [])).toBe(base);

    const split = splitClipAtFrame(base, "a", S(1));
    expect(split.clips.filter((c) => c.trackId === "t1")).toHaveLength(3);
    expect(split.clips.some((c) => c.id === "b")).toBe(true);
    expect(split.clips.some((c) => c.id === "c")).toBe(true);
    expect(split.selectedClipIds).toContain("a");
    expect(split.selectedClipIds).toContain("b");
    expect(split.selectedClipIds).toHaveLength(3);
  });

  it("trimClipEdge returns unchanged for unknown/no-op/empty clips", () => {
    const base = edl([makeClip("a", "t1", 1, 2, { offsetFrames: S(2) })]);
    expect(trimClipEdge(base, "missing", "left", 0n)).toBe(base);
    expect(trimClipEdge(base, "a", "left", S(1))).toBe(base);
    expect(trimClipEdge(base, "a", "right", S(3))).toBe(base);

    const zero = edl([makeClip("z", "t1", 0, 0, { startFrame: 100n })]);
    expect(trimClipEdge(zero, "z", "left", 0n)).toBe(zero);
  });

  it("trimClipEdge left clamps source overflow to the available duration", () => {
    const nearEnd = edl([makeClip("a", "t1", 0, 2, { offsetFrames: S(7) })]);
    const trimmed = trimClipEdge(nearEnd, "a", "left", S(1.5));
    expect(trimmed.clips[0]).toMatchObject({
      startFrame: S(1.5),
      durationFrames: S(0.5),
      offsetFrames: S(8.5),
    });

    const exactEnd = edl([makeClip("a", "t1", 0, 2, { offsetFrames: S(8) })]);
    const clamped = trimClipEdge(exactEnd, "a", "left", S(1.5));
    expect(clamped.clips[0]).toMatchObject({
      startFrame: S(1.5),
      durationFrames: S(0.5),
      offsetFrames: S(9.5),
    });

    const pastTotal = edl([makeClip("a", "t1", 0, 2, { offsetFrames: S(9) })]);
    expect(trimClipEdge(pastTotal, "a", "left", S(1))).toBe(pastTotal);

    const zeroDuration = edl(
      [
        makeClip("a", "t1", 0, 0, {
          durationFrames: 2n,
          offsetFrames: 0n,
          sourceFormat: format({ durationFrames: 90000n }),
        }),
      ],
      [track("t1", null)],
      { sampleRate: 1 },
    );
    expect(trimClipEdge(zeroDuration, "a", "left", 1n)).toBe(zeroDuration);
  });

  it("trimClipEdge right rejects exhausted source and clamps tiny source spans", () => {
    const exhausted = edl([makeClip("a", "t1", 0, 2, { offsetFrames: S(10) })]);
    expect(trimClipEdge(exhausted, "a", "right", S(3))).toBe(exhausted);

    const tiny = edl(
      [
        makeClip("a", "t1", 0, 0, {
          durationFrames: 2n,
          offsetFrames: 8n,
        }),
      ],
      [track("t1", format({ durationFrames: 10n }))],
      { sampleRate: 1 },
    );
    // Project sampleRate 1 makes the timeline span floor to zero frames.
    const tinyTrimmed = trimClipEdge(tiny, "a", "right", 10n);
    expect(tinyTrimmed.clips[0]?.durationFrames).toBe(1n);
  });

  it("stretchClipEdge covers unknown, zero-length, clamp and no-op paths", () => {
    const base = edl([makeClip("a", "t1", 0, 2)]);
    expect(stretchClipEdge(base, "missing", "right", S(4))).toBe(base);

    const zero = edl([makeClip("z", "t1", 0, 0)]);
    expect(stretchClipEdge(zero, "z", "right", S(1))).toBe(zero);

    expect(stretchClipEdge(base, "a", "right", S(2))).toBe(base);
    expect(stretchClipEdge(base, "a", "left", 0n)).toBe(base);

    const rightClamped = stretchClipEdge(base, "a", "right", 0n);
    expect(rightClamped.clips[0]?.durationFrames).toBe(1n);

    const leftClamped = stretchClipEdge(base, "a", "left", S(10));
    expect(leftClamped.clips[0]?.startFrame).toBe(S(2) - 1n);

    const leftNegative = stretchClipEdge(base, "a", "left", -S(2));
    expect(leftNegative).toBe(base);

    const hugeTarget = BigInt(10) ** 400n;
    expect(stretchClipEdge(base, "a", "right", hugeTarget)).toBe(base);

    const zeroSourceSpan = edl(
      [
        makeClip("a", "t1", 0, 0, {
          durationFrames: 1n,
          sourceFormat: format({ sampleRate: 1 }),
        }),
      ],
      undefined,
    );
    const stretched = stretchClipEdge(zeroSourceSpan, "a", "right", 2n);
    expect(stretched.clips[0]).toMatchObject({
      durationFrames: 2n,
      stretch: 2,
    });
  });

  it("moveClip covers unknown clip/track, negative start and formatless new track", () => {
    const base = edl([makeClip("a", "t1", 1, 2)], [track("t1", null)]);
    expect(moveClip(base, "missing", 0n, "t1")).toBe(base);
    expect(moveClip(base, "a", 0n, "missing")).toBe(base);

    const clamped = moveClip(base, "a", -S(1), "t1");
    expect(clamped.clips[0]?.startFrame).toBe(0n);

    const newTrack = moveClip(base, "a", S(1), null);
    expect(newTrack.tracks).toHaveLength(2);
    expect(newTrack.tracks[1]?.format).toBeUndefined();
  });

  it("joinCheck rejects missing clips and joins equal-source mismatched stretch/pitch", () => {
    const makePair = (overrides: Partial<Clip> = {}): Edl =>
      edl([
        makeClip("a", "t1", 0, 1, {
          sourceId: "same",
          sourceName: "same.wav",
        }),
        makeClip("b", "t1", 1, 1, {
          sourceId: "same",
          sourceName: "same.wav",
          offsetFrames: S(1),
          ...overrides,
        }),
      ]);

    const missing = joinCheck(makePair(), ["a", "missing"]);
    expect(missing).toEqual({
      ok: false,
      reason: "Selected clip was not found",
    });

    const stretch = joinCheck(makePair({ stretch: 2 }), ["a", "b"]);
    expect(stretch.ok).toBe(false);
    if (!stretch.ok) expect(stretch.reason).toMatch(/stretch/i);

    const pitch = joinCheck(makePair({ pitchSemitones: 2 }), ["a", "b"]);
    expect(pitch.ok).toBe(false);
    if (!pitch.ok) expect(pitch.reason).toMatch(/pitch/i);

    expect(joinCheck(makePair(), ["b", "a"]).ok).toBe(true);
    const three = edl([
      makeClip("a", "t1", 0, 1, {
        sourceId: "same",
        sourceName: "same.wav",
      }),
      makeClip("b", "t1", 1, 1, {
        sourceId: "same",
        sourceName: "same.wav",
        offsetFrames: S(1),
      }),
      makeClip("c", "t1", 2, 1, {
        sourceId: "same",
        sourceName: "same.wav",
        offsetFrames: S(2),
      }),
    ]);
    expect(joinCheck(three, ["c", "a", "b"]).ok).toBe(true);

    const sameStart = edl([
      makeClip("a", "t1", 0, 1),
      makeClip("b", "t1", 0, 1, { startFrame: 0n }),
    ]);
    expect(joinCheck(sameStart, ["a", "b"]).ok).toBe(false);
  });

  it("joinClips deduplicates selections and preserves non-joined clips", () => {
    const base = edl(
      [
        makeClip("a", "t1", 0, 1, {
          sourceId: "same",
          sourceName: "same.wav",
        }),
        makeClip("b", "t1", 1, 1, {
          sourceId: "same",
          sourceName: "same.wav",
          offsetFrames: S(1),
        }),
        makeClip("c", "t2", 0, 1),
      ],
      undefined,
      { selectedClipIds: ["a", "a", "b", "c"] },
    );
    const joined = joinClips(base, ["a", "b"]);
    expect(joined.clips.map((c) => c.id)).toEqual(["a", "c"]);
    expect(joined.selectedClipIds).toEqual(["a", "c"]);
    expect(joined.clips.find((c) => c.id === "a")?.durationFrames).toBe(S(2));
  });
});

describe("pitch and speed edge branches", () => {
  it("changePitch ignores zero/non-finite deltas and overflowing pitches", () => {
    const base = edl([makeClip("a", "t1", 0, 1)]);
    expect(changePitch(base, ["a"], 0)).toBe(base);
    expect(changePitch(base, ["a"], Number.NaN)).toBe(base);
    expect(changePitch(base, [], 1)).toBe(base);

    const overflow = edl([
      makeClip("a", "t1", 0, 1, { pitchSemitones: Number.MAX_VALUE }),
    ]);
    expect(changePitch(overflow, ["a"], Number.MAX_VALUE)).toBe(overflow);
  });

  it("setClipSpeedPercent handles missing clip, non-finite ratio and unchanged speed", () => {
    const base = edl([makeClip("a", "t1", 0, 1)]);
    expect(setClipSpeedPercent(base, "missing", 200)).toBe(base);
    expect(setClipSpeedPercent(base, "a", Number.MIN_VALUE)).toBe(base);
    expect(setClipSpeedPercent(base, "a", 100)).toBe(base);
    expect(setClipSpeedPercent(base, "a", 100 / 1.0000004)).toBe(base);

    const zeroSpan = edl([makeClip("a", "t1", 0, 1, { durationFrames: 0n })]);
    const sped = setClipSpeedPercent(zeroSpan, "a", 200);
    expect(sped.clips[0]).toMatchObject({
      stretch: 0.5,
      durationFrames: 1n,
    });
  });

  it("applyPitchAndSpeed rejects invalid settings and no-op speed ratio", () => {
    const base = edl([makeClip("a", "t1", 0, 1)]);
    const invalid = [
      { semitones: Number.NaN, cents: 0, speedPercent: 100 },
      { semitones: 0, cents: Infinity, speedPercent: 100 },
      { semitones: 0, cents: 0, speedPercent: 0 },
      { semitones: 0, cents: 0, speedPercent: Number.NaN },
      {
        semitones: Number.MAX_VALUE,
        cents: Number.MAX_VALUE,
        speedPercent: 100,
      },
    ];
    for (const settings of invalid) {
      expect(
        applyPitchAndSpeed(base, ["a"], {
          ...settings,
          formantCompensation: false,
        }),
      ).toBe(base);
    }
    expect(
      applyPitchAndSpeed(base, ["a"], {
        semitones: 0,
        cents: 0,
        speedPercent: Number.MIN_VALUE,
        formantCompensation: false,
      }),
    ).toBe(base);
  });

  it("applyPitchAndSpeed short-circuits unchanged and each field change", () => {
    const base = edl([makeClip("a", "t1", 0, 1)]);
    expect(
      applyPitchAndSpeed(base, ["a"], {
        semitones: 0,
        cents: 0,
        speedPercent: 100,
        formantCompensation: false,
      }),
    ).toBe(base);

    const formantOnly = applyPitchAndSpeed(base, ["a"], {
      semitones: 0,
      cents: 0,
      speedPercent: 100,
      formantCompensation: true,
    });
    expect(formantOnly.clips[0]?.formantCompensation).toBe(true);

    const slower = applyPitchAndSpeed(base, ["a"], {
      semitones: 0,
      cents: 0,
      speedPercent: 50,
      formantCompensation: false,
    });
    expect(slower.clips[0]).toMatchObject({
      durationFrames: S(2),
      stretch: 2,
    });

    const sameDuration = edl([
      makeClip("a", "t1", 0, 0, {
        durationFrames: 1n,
        sourceFormat: format({ sampleRate: 44100 }),
      }),
    ]);
    const stretchOnly = applyPitchAndSpeed(sameDuration, ["a"], {
      semitones: 0,
      cents: 0,
      speedPercent: 200,
      formantCompensation: false,
    });
    expect(stretchOnly.clips[0]).toMatchObject({
      durationFrames: 1n,
      stretch: 0.5,
    });
  });
});
