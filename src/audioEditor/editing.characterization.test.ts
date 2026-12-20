import { describe, expect, it } from "vitest";
import type { AudioFormatInfo, Clip, Edl, Track } from "./edl";
import { TRACK_COLOR_PALETTE } from "./trackColors";
import {
  applyPitchAndSpeed,
  applyTrackSetup,
  assertEdlInvariants,
  changePitch,
  clipPitch,
  clipSpeedPercent,
  clipStretch,
  copySelection,
  cutSelection,
  deleteSelection,
  deleteTrack,
  duplicateSelection,
  duplicateTrack,
  editCommand,
  formatSpeedPercentValue,
  joinCheck,
  joinClips,
  moveClip,
  pasteClipboard,
  renameClip,
  renameTrack,
  rippleDeleteSelection,
  selectClipRange,
  setClipSelection,
  setClipSpeedPercent,
  setTrackSampleFormat,
  setTrackSampleRate,
  silenceSelection,
  splitAtFrames,
  splitClipAtFrame,
  stretchClipEdge,
  toggleClipSelection,
  trimClipEdge,
  trimToSelection,
  validateEdl,
  type ClipboardItem,
  type TimeSelection,
} from "./editing";

const SR = 48000;
const S = (seconds: number): bigint => BigInt(Math.round(seconds * SR));

function format(overrides: Partial<AudioFormatInfo> = {}): AudioFormatInfo {
  return {
    format: "wav",
    channels: 2,
    sampleRate: SR,
    bitDepth: 16,
    durationFrames: S(10),
    sizeBytes: 1000,
    md5: "md5",
    ...overrides,
  };
}

function track(
  id: string,
  fmt: AudioFormatInfo | null = format(),
  extra: Partial<Track> = {},
): Track {
  const base: Track = {
    id,
    name: id,
    volumeDb: 0,
    muted: false,
    solo: false,
    color: TRACK_COLOR_PALETTE[0],
    ...extra,
  };
  return fmt ? { ...base, format: fmt } : base;
}

function makeClip(
  id: string,
  trackId: string,
  startSeconds: number,
  durationSeconds: number,
  extra: Partial<Clip> = {},
): Clip {
  return {
    id,
    name: id,
    sourceName: `${id}.wav`,
    sourceId: `src-${id}`,
    trackId,
    startFrame: S(startSeconds),
    durationFrames: S(durationSeconds),
    offsetFrames: 0n,
    stretch: 1,
    pitchSemitones: 0,
    ...extra,
    color: extra.color ?? TRACK_COLOR_PALETTE[0],
  };
}

function clipNoSource(
  id: string,
  trackId: string,
  startSeconds: number,
  durationSeconds: number,
  extra: Partial<Clip> = {},
): Clip {
  const clip = makeClip(id, trackId, startSeconds, durationSeconds, extra);
  delete clip.sourceId;
  return clip;
}

function edl(
  clips: Clip[],
  tracks: Track[] = [track("t1"), track("t2")],
  patch: Partial<Edl> = {},
): Edl {
  return {
    sampleRate: SR,
    tracks,
    clips,
    selectedTrackId: tracks[0]?.id ?? null,
    selectedClipIds: [],
    ...patch,
  };
}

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

describe("track operations edge branches", () => {
  it("resolves default formats from clips and scales duration edge cases", () => {
    const defaulted = edl(
      [
        makeClip("b", "t1", 2, 1),
        makeClip("a", "t1", 0, 1),
        makeClip("c", "t2", 5, 1),
      ],
      [track("t1", null), track("t2", null)],
    );
    expect(setTrackSampleRate(defaulted, "t1", SR)).toBe(defaulted);

    const zeroRate = edl(
      [makeClip("a", "t1", 0, 1)],
      [track("t1", format({ sampleRate: 0, durationFrames: 123n }))],
    );
    const resampled = setTrackSampleRate(zeroRate, "t1", SR);
    expect(resampled.tracks[0]?.format?.sampleRate).toBe(SR);
    expect(resampled.tracks[0]?.format?.durationFrames).toBe(123n);

    const base = edl(
      [makeClip("a", "t1", 0, 1)],
      [track("t1", format({ channels: 2 }))],
    );
    const channelOnly = applyTrackSetup(base, "t1", {
      format: "WAV",
      channels: 1,
      sampleRate: SR,
      bitDepth: 16,
    });
    expect(channelOnly.tracks[0]?.format?.channels).toBe(1);

    const bitDepthOnly = applyTrackSetup(base, "t1", {
      format: "wav",
      channels: 2,
      sampleRate: SR,
      bitDepth: 24,
    });
    expect(bitDepthOnly.tracks[0]?.format?.bitDepth).toBe(24);

    const same = applyTrackSetup(base, "t1", {
      format: "wav",
      channels: 2,
      sampleRate: SR,
      bitDepth: 16,
    });
    expect(same).toBe(base);
  });

  it("renameTrack ignores missing and unchanged names", () => {
    const base = edl([], [track("t1")]);
    expect(renameTrack(base, "missing", "X")).toBe(base);
    expect(renameTrack(base, "t1", " t1 ")).toBe(base);
    expect(renameTrack(base, "t1", " Voice ").tracks[0]?.name).toBe("Voice");
  });

  it("duplicateTrack ignores missing tracks and suffixes repeated copy names", () => {
    const base = edl([], [track("t1")]);
    expect(duplicateTrack(base, "missing")).toBe(base);

    const once = duplicateTrack(base, "t1");
    const twice = duplicateTrack(once, "t1");
    const thrice = duplicateTrack(twice, "t1");
    expect(thrice.tracks.map((t) => t.name)).toEqual([
      "t1",
      "t1 copy 3",
      "t1 copy 2",
      "t1 copy",
    ]);

    const withFormats = edl(
      [
        makeClip("a", "t1", 0, 1, {
          sourceFormat: format({ format: "flac" }),
        }),
      ],
      [track("t1")],
    );
    const duplicated = duplicateTrack(withFormats, "t1");
    const clone = duplicated.clips.find((c) => c.trackId !== "t1");
    expect(clone?.sourceFormat).toEqual({ ...format({ format: "flac" }) });
    expect(clone?.sourceFormat).not.toBe(withFormats.clips[0]?.sourceFormat);
  });

  it("deleteTrack falls back selection through next, previous and null", () => {
    const base = edl([], [track("t0"), track("t1"), track("t2")], {
      selectedTrackId: "t1",
    });
    expect(deleteTrack(base, "missing")).toBe(base);

    const selectedMiddle = deleteTrack(base, "t1");
    expect(selectedMiddle.selectedTrackId).toBe("t2");

    const lastSelected = edl([], [track("t0"), track("t1"), track("t2")], {
      selectedTrackId: "t2",
    });
    expect(deleteTrack(lastSelected, "t2").selectedTrackId).toBe("t1");

    const onlySelected = edl([], [track("t0")], {
      selectedTrackId: "t0",
    });
    expect(deleteTrack(onlySelected, "t0").selectedTrackId).toBeNull();

    const otherSelected = deleteTrack(base, "t0");
    expect(otherSelected.selectedTrackId).toBe("t1");
  });

  it("setTrackSampleFormat covers missing, invalid depth, no-op and format fallback", () => {
    const wav = edl([], [track("t1", format({ format: "wav" }))]);
    expect(setTrackSampleFormat(wav, "missing", 24)).toBe(wav);
    expect(setTrackSampleFormat(wav, "t1", 20)).toBe(wav);
    expect(setTrackSampleFormat(wav, "t1", 16)).toBe(wav);
    expect(setTrackSampleFormat(wav, "t1", 24).tracks[0]?.format).toMatchObject(
      { format: "wav", bitDepth: 24 },
    );

    const mp3 = edl([], [track("t1", format({ format: "mp3" }))]);
    expect(setTrackSampleFormat(mp3, "t1", 24).tracks[0]?.format).toMatchObject(
      { format: "wav", bitDepth: 24 },
    );
  });

  it("setTrackSampleRate validates range and ignores missing/same rate", () => {
    const base = edl([], [track("t1", format({ sampleRate: 44100 }))]);
    for (const rate of [1.5, 999, 384001, Number.NaN]) {
      expect(setTrackSampleRate(base, "t1", rate)).toBe(base);
    }
    expect(setTrackSampleRate(base, "missing", 48000)).toBe(base);

    const same = edl([], [track("t1", format({ sampleRate: 48000 }))]);
    expect(setTrackSampleRate(same, "t1", 48000)).toBe(same);
  });

  it("applyTrackSetup rejects invalid setup fields and missing track", () => {
    const base = edl([], [track("t1")]);
    const invalid = [
      { format: "   ", channels: 2, sampleRate: SR, bitDepth: 16 },
      { format: "wav", channels: 0, sampleRate: SR, bitDepth: 16 },
      { format: "wav", channels: 9, sampleRate: SR, bitDepth: 16 },
      { format: "wav", channels: 1.5, sampleRate: SR, bitDepth: 16 },
      { format: "wav", channels: 2, sampleRate: 999, bitDepth: 16 },
      { format: "wav", channels: 2, sampleRate: 384001, bitDepth: 16 },
      { format: "wav", channels: 2, sampleRate: 1.5, bitDepth: 16 },
      { format: "wav", channels: 2, sampleRate: SR, bitDepth: 20 },
    ];
    for (const setup of invalid) {
      expect(applyTrackSetup(base, "t1", setup)).toBe(base);
    }
    expect(
      applyTrackSetup(base, "missing", {
        format: "wav",
        channels: 2,
        sampleRate: SR,
        bitDepth: 16,
      }),
    ).toBe(base);
  });
});

function item(overrides: Partial<ClipboardItem> = {}): ClipboardItem {
  return {
    sourceName: "src.wav",
    sourceId: "src",
    sourceFormat: format(),
    name: "item",
    color: TRACK_COLOR_PALETTE[2],
    relativeStartFrame: 0n,
    durationFrames: S(1),
    offsetFrames: 0n,
    stretch: 1,
    pitchSemitones: 0,
    originTrackId: "t1",
    ...overrides,
  };
}

describe("clipboard and selection-removal edge branches", () => {
  it("renameClip ignores missing/unchanged names and trims", () => {
    const base = edl([makeClip("a", "t1", 0, 1)]);
    expect(renameClip(base, "missing", "X")).toBe(base);
    expect(renameClip(base, "a", " a ")).toBe(base);
    expect(renameClip(base, "a", " New ").clips[0]?.name).toBe("New");
  });

  it("copySelection covers range overlap arms, sorting and missing source metadata", () => {
    const base = edl(
      [
        makeClip("insideA", "t1", 1.5, 0.25),
        makeClip("before", "t1", 0, 0.5),
        makeClip("rightOverlap", "t1", 2.5, 1),
        clipNoSource("leftOverlap", "t1", 0.5, 1),
        makeClip("insideB", "t1", 1.5, 0.25),
        makeClip("after", "t1", 4, 1),
        clipNoSource("other", "t2", 1, 1),
      ],
      [track("t1", null), track("t2", null)],
    );
    const selection: TimeSelection = {
      startFrame: S(1),
      endFrame: S(3),
      trackIds: ["t1"],
    };
    const board = copySelection(base, selection, []);
    expect(board.items.map((i) => i.name)).toEqual([
      "leftOverlap",
      "insideA",
      "insideB",
      "rightOverlap",
    ]);
    expect(board.items.map((i) => i.relativeStartFrame)).toEqual([
      0n,
      S(0.5),
      S(0.5),
      S(1.5),
    ]);
    expect(board.items[0]?.sourceId).toBeUndefined();

    const allTracks = copySelection(
      edl(
        [makeClip("a", "t1", 0, 1), makeClip("b", "t2", 0, 1)],
        [track("t1"), track("t2")],
      ),
      { startFrame: 0n, endFrame: S(1), trackIds: [] },
      [],
    );
    expect(allTracks.items.map((i) => i.name).sort()).toEqual(["a", "b"]);

    expect(copySelection(base, null, [])).toEqual({ items: [] });
    expect(copySelection(base, null, ["missing"])).toEqual({ items: [] });

    const multi = edl([
      clipNoSource("c1", "t1", 2, 1),
      makeClip("c2", "t1", 1, 1),
    ]);
    const picked = copySelection(multi, null, ["c1", "c2"]);
    expect(picked.items.map((i) => [i.name, i.relativeStartFrame])).toEqual([
      ["c1", S(1)],
      ["c2", 0n],
    ]);
    expect(picked.items[0]?.sourceId).toBeUndefined();
  });

  it("pasteClipboard handles empty/fallback targets, sorting, negative playhead and bare items", () => {
    const base = edl([makeClip("a", "t1", 0, 1)], [track("t1"), track("t2")], {
      selectedTrackId: "t2",
    });
    expect(pasteClipboard(base, { items: [] }, 0n, "t1")).toBe(base);

    const invalidTarget = pasteClipboard(
      base,
      { items: [item()] },
      0n,
      "missing",
    );
    expect(invalidTarget.clips.find((c) => c.name === "item")?.trackId).toBe(
      "t2",
    );

    const invalidSelected = pasteClipboard(
      { ...base, selectedTrackId: "missing" },
      { items: [item()] },
      0n,
      null,
    );
    expect(invalidSelected.clips.find((c) => c.name === "item")?.trackId).toBe(
      "t1",
    );

    const noTracks = edl([], [], { selectedTrackId: null });
    expect(pasteClipboard(noTracks, { items: [item()] }, 0n, null)).toBe(
      noTracks,
    );

    const sortBase = edl([], [track("t1"), track("t2")]);
    const sorted = pasteClipboard(
      sortBase,
      {
        items: [
          item({ name: "late", relativeStartFrame: S(1) }),
          item({ name: "tieA" }),
          item({ name: "tieB" }),
          item({ name: "tieC" }),
        ],
      },
      0n,
      "t1",
    );
    expect(sorted.clips.map((c) => c.name)).toEqual(["tieC", "late"]);
    expect(sorted.clips.map((c) => c.id)).toEqual(["paste-0~3", "paste-48000"]);

    const bare = item({ name: "bare" });
    delete bare.sourceId;
    delete bare.sourceFormat;
    const clamped = pasteClipboard(base, { items: [bare] }, -100n, "t1");
    const bareClip = clamped.clips.find((c) => c.name === "bare");
    expect(bareClip?.startFrame).toBe(0n);
    expect(bareClip?.sourceId).toBeUndefined();
    expect(bareClip?.sourceFormat).toBeUndefined();
  });

  it("cut/delete/silence apply selected-clip ids and empty-selection guards", () => {
    const base = edl([
      makeClip("a", "t1", 0, 1),
      makeClip("b", "t1", 2, 1),
      makeClip("c", "t2", 0, 1),
    ]);

    const cut = cutSelection(base, null, ["a", "c"]);
    expect(cut.clipboard.items.map((i) => i.name)).toEqual(["a", "c"]);
    expect(cut.edl.clips.map((c) => c.id)).toEqual(["b"]);

    const emptyCut = cutSelection(base, null, []);
    expect(emptyCut.clipboard).toEqual({ items: [] });
    expect(emptyCut.edl).toBe(base);

    const missingCut = cutSelection(base, null, ["missing"]);
    expect(missingCut.clipboard).toEqual({ items: [] });
    expect(missingCut.edl).toBe(base);

    const deleted = deleteSelection(base, null, ["a"]);
    expect(deleted.clips.map((c) => c.id)).toEqual(["b", "c"]);
    expect(deleteSelection(base, null, [])).toBe(base);
    expect(deleteSelection(base, null, ["missing"])).toBe(base);

    const silenced = silenceSelection(base, null, ["a"]);
    expect(silenced.clips.map((c) => c.id)).toEqual(["b", "c"]);
    expect(silenceSelection(base, null, [])).toBe(base);
  });

  it("delete/ripple range handles clips before/after, keeps id on right-only split and no-op", () => {
    const gapBase = edl([
      makeClip("before", "t1", 0, 1),
      makeClip("after", "t1", 5, 1),
    ]);
    const range: TimeSelection = {
      startFrame: S(2),
      endFrame: S(3),
      trackIds: ["t1"],
    };
    expect(deleteSelection(gapBase, range, [])).toBe(gapBase);

    const rippled = rippleDeleteSelection(gapBase, range, []);
    expect(rippled.clips.find((c) => c.id === "before")?.startFrame).toBe(0n);
    expect(rippled.clips.find((c) => c.id === "after")?.startFrame).toBe(S(4));

    const insideBase = edl([
      makeClip("before", "t1", 0, 1),
      makeClip("inside", "t1", 2, 0.5),
      makeClip("after", "t1", 5, 1),
    ]);
    const innerRange: TimeSelection = {
      startFrame: S(1.5),
      endFrame: S(3),
      trackIds: ["t1"],
    };
    const deletedInside = deleteSelection(insideBase, innerRange, []);
    expect(deletedInside.clips.map((c) => c.id)).toEqual(["before", "after"]);

    const rightOnlyBase = edl([makeClip("x", "t1", 2, 2)]);
    const startRange: TimeSelection = {
      startFrame: S(2),
      endFrame: S(3),
      trackIds: ["t1"],
    };
    const rightOnly = deleteSelection(rightOnlyBase, startRange, []);
    expect(rightOnly.clips).toHaveLength(1);
    expect(rightOnly.clips[0]).toMatchObject({
      id: "x",
      startFrame: S(3),
      durationFrames: S(1),
      offsetFrames: S(1),
    });
    const rippleRightOnly = rippleDeleteSelection(
      rightOnlyBase,
      startRange,
      [],
    );
    expect(rippleRightOnly.clips[0]).toMatchObject({
      id: "x",
      startFrame: S(2),
      offsetFrames: S(1),
    });
  });

  it("rippleDeleteSelection by clip ids closes gaps per target track", () => {
    const base = edl(
      [
        makeClip("before", "t1", 0, 0.5),
        makeClip("a", "t1", 1, 1),
        makeClip("b", "t1", 3, 1),
        makeClip("after", "t1", 5, 1),
        makeClip("other", "t2", 5, 1),
        makeClip("t2target", "t2", 1, 1),
      ],
      [track("t1"), track("t2")],
      { selectedClipIds: ["a", "b", "t2target"] },
    );
    const result = rippleDeleteSelection(base, null, ["a", "b", "t2target"]);
    expect(result.clips.map((c) => [c.id, c.startFrame])).toEqual([
      ["before", 0n],
      ["after", S(3)],
      ["other", S(4)],
    ]);
    expect(result.selectedClipIds).toEqual([]);

    const empty = edl([makeClip("a", "t1", 0, 1)]);
    expect(rippleDeleteSelection(empty, null, [])).toBe(empty);
  });

  it("trimToSelection keeps inside clips, drops outside clips and trims spanning clips", () => {
    const base = edl(
      [
        makeClip("before", "t1", 0, 0.5),
        makeClip("inside", "t1", 1.2, 0.3, { offsetFrames: S(2) }),
        makeClip("tail", "t1", 1.5, 1, { offsetFrames: S(3) }),
        makeClip("span", "t1", 0.5, 2.5),
        makeClip("after", "t1", 2.5, 0.5),
        makeClip("untouched", "t2", 0, 1),
      ],
      [track("t1"), track("t2")],
    );
    const range: TimeSelection = {
      startFrame: S(1),
      endFrame: S(2),
      trackIds: ["t1"],
    };
    const trimmed = trimToSelection(base, range, []);
    expect(trimmed.clips.find((c) => c.id === "inside")).toEqual(base.clips[1]);
    expect(trimmed.clips.find((c) => c.id === "span")).toMatchObject({
      startFrame: S(1),
      durationFrames: S(1),
      offsetFrames: S(0.5),
    });
    expect(trimmed.clips.find((c) => c.id === "before")).toBeUndefined();
    expect(trimmed.clips.find((c) => c.id === "after")).toBeUndefined();
    expect(trimmed.clips.find((c) => c.id === "tail")).toMatchObject({
      startFrame: S(1.5),
      durationFrames: S(0.5),
      offsetFrames: S(3),
    });
    expect(trimmed.clips.find((c) => c.id === "untouched")).toEqual(
      base.clips[5],
    );

    const zero = edl([makeClip("z", "t1", 0, 0, { durationFrames: 0n })]);
    expect(trimToSelection(zero, null, ["z"])).toBe(zero);

    const empty = edl([makeClip("a", "t1", 0, 1)]);
    expect(trimToSelection(empty, null, [])).toBe(empty);
    expect(trimToSelection(empty, null, ["missing"])).toBe(empty);

    const multi = edl(
      [
        makeClip("a", "t1", 2, 1),
        makeClip("b", "t1", 4, 1),
        makeClip("c", "t2", 1, 0.5),
      ],
      [track("t1"), track("t2")],
    );
    const multiTrimmed = trimToSelection(multi, null, ["a", "b", "c"]);
    expect(multiTrimmed.clips.map((c) => c.id)).toEqual(["a", "b", "c"]);
  });

  it("duplicateSelection guards empty selection and empty range clipboard", () => {
    const base = edl([makeClip("a", "t1", 5, 1)]);
    expect(duplicateSelection(base, null, [])).toBe(base);
    expect(duplicateSelection(base, null, ["missing"])).toBe(base);
    expect(
      duplicateSelection(
        base,
        { startFrame: 0n, endFrame: S(1), trackIds: ["t1"] },
        [],
      ),
    ).toBe(base);
  });

  it("duplicateSelection range splits at insert point, shifts clips and skips other tracks", () => {
    const base = edl(
      [
        makeClip("before", "t1", 0, 0.5),
        makeClip("cross", "t1", 1.5, 1),
        makeClip("after", "t1", 3, 0.5),
        makeClip("other", "t2", 0, 1),
      ],
      [track("t1"), track("t2")],
    );
    const range: TimeSelection = {
      startFrame: 0n,
      endFrame: S(2),
      trackIds: ["t1"],
    };
    const duplicated = duplicateSelection(base, range, []);
    const byId = new Map(duplicated.clips.map((c) => [c.id, c]));
    expect(byId.get("before")?.startFrame).toBe(0n);
    const rightPiece = duplicated.clips.find((c) => c.id.startsWith("cross~i"));
    expect(rightPiece).toMatchObject({
      startFrame: S(4),
      durationFrames: S(0.5),
      offsetFrames: S(0.5),
    });
    expect(byId.get("cross")?.durationFrames).toBe(S(0.5));
    expect(byId.get("after")?.startFrame).toBe(S(5));
    expect(byId.get("other")?.startFrame).toBe(0n);
    expect(duplicated.clips).toHaveLength(7);
  });

  it("duplicateSelection range handles equal relative starts and bare source metadata", () => {
    const base = edl(
      [clipNoSource("a", "t1", 0, 1), clipNoSource("b", "t2", 0, 1)],
      [track("t1", null), track("t2", null)],
    );
    const duplicated = duplicateSelection(
      base,
      {
        startFrame: 0n,
        endFrame: S(1),
        trackIds: ["t1", "t2"],
      },
      [],
    );
    expect(duplicated.clips).toHaveLength(4);
    const clones = duplicated.clips.filter((c) => c.id.startsWith("dup-"));
    expect(clones).toHaveLength(2);
    expect(
      clones.every(
        (c) => c.sourceId === undefined && c.sourceFormat === undefined,
      ),
    ).toBe(true);
  });

  it("duplicateSelection by clip ids tracks bounds/tracks and clones source format", () => {
    const flac = format({ format: "flac" });
    const base = edl(
      [
        makeClip("s1", "t1", 2, 1, { sourceFormat: flac }),
        makeClip("s2", "t1", 4, 2),
        makeClip("s3", "t2", 1, 1),
      ],
      [track("t1"), track("t2")],
    );
    const duplicated = duplicateSelection(base, null, ["s1", "s2", "s3"]);
    expect(duplicated.clips).toHaveLength(6);
    const s1Clone = duplicated.clips.find(
      (c) => c.name === "s1" && c.id !== "s1",
    );
    expect(s1Clone?.startFrame).toBe(S(7));
    expect(s1Clone?.sourceFormat).toEqual(flac);
    expect(s1Clone?.sourceFormat).not.toBe(flac);
    expect(
      duplicated.clips.some((c) => c.name === "s2" && c.startFrame === S(9)),
    ).toBe(true);
  });
});
