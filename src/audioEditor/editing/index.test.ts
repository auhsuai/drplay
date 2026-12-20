import { describe, expect, it } from "vitest";
import type { AudioFormatInfo, Clip, Edl, Track } from "../edl";
import { UndoStack } from "../edl";
import { TRACK_COLOR_PALETTE } from "../trackColors";
import { sourceFrameForTimelineFrame } from "../waveform";
import {
  applyPitchAndSpeed,
  applyTrackSetup,
  assertEdlInvariants,
  changePitch,
  copySelection,
  cutSelection,
  deleteSelection,
  duplicateSelection,
  editCommand,
  isStretchOutOfQualityRange,
  deleteTrack,
  duplicateTrack,
  joinCheck,
  joinClips,
  moveClip,
  pasteClipboard,
  renameClip,
  renameTrack,
  rippleDeleteSelection,
  selectAllClips,
  selectClipRange,
  setClipSpeedPercent,
  setTrackSampleFormat,
  setTrackSampleRate,
  silenceSelection,
  splitAtFrames,
  stretchClipEdge,
  trimClipEdge,
  trimToSelection,
  validateEdl,
  type TimeSelection,
} from "./index";

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) {
    throw new Error("expected value to be defined");
  }
  return value;
}

const SR = 48000;

function format(
  durationSeconds: number,
  sampleRate = SR,
  channels = 2,
  name = "wav",
): AudioFormatInfo {
  return {
    format: name,
    channels,
    sampleRate,
    bitDepth: 16,
    durationFrames: BigInt(Math.round(durationSeconds * sampleRate)),
    sizeBytes: 1000,
    md5: "md5",
  };
}

function track(
  id: string,
  fmt: AudioFormatInfo = format(10),
  extra: Partial<Track> = {},
): Track {
  return {
    id,
    name: id,
    volumeDb: 0,
    muted: false,
    solo: false,
    format: fmt,
    ...extra,
    color: extra.color ?? TRACK_COLOR_PALETTE[0],
  };
}

function clip(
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
    startFrame: BigInt(Math.round(startSeconds * SR)),
    durationFrames: BigInt(Math.round(durationSeconds * SR)),
    offsetFrames: 0n,
    stretch: 1,
    pitchSemitones: 0,
    ...extra,
    color: extra.color ?? TRACK_COLOR_PALETTE[0],
  };
}

function edl(clips: Clip[], tracks?: Track[]): Edl {
  return {
    sampleRate: SR,
    tracks: tracks ?? [track("t1"), track("t2")],
    clips,
    selectedTrackId: "t1",
    selectedClipIds: [],
  };
}

describe("EDL invariants and commands", () => {
  it("rejects negative duration/offset, source overflow, overlaps and unknown tracks", () => {
    expect(
      validateEdl(edl([clip("a", "t1", 0, 1, { durationFrames: -1n })])),
    ).not.toEqual([]);
    expect(
      validateEdl(edl([clip("a", "t1", 0, 1, { offsetFrames: -1n })])),
    ).not.toEqual([]);
    // Track format is 10s; offset 9s + 2s overflows.
    expect(
      validateEdl(
        edl([clip("a", "t1", 0, 2, { offsetFrames: BigInt(9 * SR) })]),
      ),
    ).not.toEqual([]);
    expect(
      validateEdl(edl([clip("a", "t1", 0, 2), clip("b", "t1", 1, 2)])),
    ).not.toEqual([]);
    expect(validateEdl(edl([clip("a", "missing", 0, 1)]))).not.toEqual([]);
    expect(() => {
      assertEdlInvariants(edl([clip("a", "t1", 0, 1)]));
    }).not.toThrow();
  });

  it("checks source bounds with stretch and source sample rate ratio", () => {
    // 44.1k source in 48k project, stretch=2 => timeline 2s consumes 1s source.
    const fmt44 = format(1.0, 44100);
    const c = clip("a", "t1", 0, 1.5, {
      stretch: 2,
      sourceFormat: fmt44,
      offsetFrames: BigInt(Math.round(0.5 * 44100)),
    });
    // 1.5s timeline at stretch 2 consumes 0.75s source; offset 0.5 + 0.75 > 1.0.
    expect(validateEdl(edl([c], [track("t1", fmt44)]))).not.toEqual([]);
    const ok = {
      ...c,
      durationFrames: BigInt(SR),
    };
    expect(validateEdl(edl([ok], [track("t1", fmt44)]))).toEqual([]);
  });

  it("applies and reverts edit commands via UndoStack, restoring eaten clips exactly", () => {
    const stack = new UndoStack();
    const original = edl([clip("a", "t1", 0, 6), clip("b", "t1", 7, 2)]);
    const before = structuredClone(original);
    // Move b onto a: underlying clip is eaten where they overlap.
    const moved = stack.execute(
      original,
      editCommand("move", "Move clip", (state) =>
        moveClip(state, "b", BigInt(3 * SR), "t1"),
      ),
    );
    assertEdlInvariants(moved);
    expect(moved.clips.find((c) => c.id === "a")).toMatchObject({
      startFrame: 0n,
      durationFrames: BigInt(3 * SR),
    });
    const restored = stack.undo(moved);
    expect(restored).toEqual(before);
    const redone = stack.redo(restored);
    expect(redone).toEqual(moved);
  });
});

describe("split and join", () => {
  it("splits at a frame with no sample loss, honoring stretch mapping", () => {
    const base = edl(
      [
        clip("a", "t1", 0, 2, {
          startFrame: BigInt(SR),
          durationFrames: BigInt(2 * SR),
          offsetFrames: 1000n,
          stretch: 2,
          sourceFormat: format(10, 44100),
        }),
      ],
      [track("t1", format(10, 44100))],
    );
    const splitAt = BigInt(2 * SR); // 1s into the 2s clip
    const result = splitAtFrames(base, [splitAt]);
    assertEdlInvariants(result);
    const left = result.clips.find((c) => c.id === "a");
    const right = result.clips.find((c) => c.id !== "a");
    expect(left).toBeDefined();
    expect(right).toBeDefined();
    expect(left?.startFrame).toBe(BigInt(SR));
    expect(left?.durationFrames).toBe(BigInt(SR));
    expect(right?.startFrame).toBe(splitAt);
    expect(right?.durationFrames).toBe(BigInt(SR));
    expect((left?.durationFrames ?? 0n) + (right?.durationFrames ?? 0n)).toBe(
      BigInt(2 * SR),
    );
    const expectedOffset = sourceFrameForTimelineFrame(
      must(base.clips[0]),
      splitAt,
      SR,
      44100,
    );
    expect(right?.offsetFrames).toBe(expectedOffset);
    // Source end unchanged after split.
    const endBefore = sourceFrameForTimelineFrame(
      must(base.clips[0]),
      BigInt(3 * SR),
      SR,
      44100,
    );
    const endAfter = sourceFrameForTimelineFrame(
      must(right),
      splitAt + (right?.durationFrames ?? 0n),
      SR,
      44100,
    );
    expect(endAfter).toBe(endBefore);
    expect(left?.stretch).toBe(2);
    expect(right?.stretch).toBe(2);
  });

  it("splits at both edges of a time selection and leaves boundaries untouched", () => {
    const base = edl([clip("a", "t1", 0, 5)]);
    const result = splitAtFrames(base, [
      BigInt(SR),
      BigInt(3 * SR),
      // boundary frame 0 must not create a zero-length piece
      0n,
    ]);
    assertEdlInvariants(result);
    expect(result.clips).toHaveLength(3);
    const spans = result.clips
      .map((c) => [c.startFrame, c.durationFrames] as const)
      .sort((x, y) => (x[0] < y[0] ? -1 : 1));
    expect(spans).toEqual([
      [0n, BigInt(SR)],
      [BigInt(SR), BigInt(2 * SR)],
      [BigInt(3 * SR), BigInt(2 * SR)],
    ]);
    expect(() => splitAtFrames(base, [0n, BigInt(5 * SR)])).not.toThrow();
    expect(splitAtFrames(base, [0n]).clips).toHaveLength(1);
  });

  it("joins split clips back without drift and rejects ineligible clips with reasons", () => {
    const base = edl([clip("a", "t1", 0, 3, { offsetFrames: BigInt(2 * SR) })]);
    const split = splitAtFrames(base, [BigInt(SR)]);
    const ids = split.clips.map((c) => c.id);
    expect(joinCheck(split, ids).ok).toBe(true);
    const joined = joinClips(split, ids);
    assertEdlInvariants(joined);
    expect(joined.clips).toHaveLength(1);
    const merged = must(joined.clips[0]);
    expect(merged.startFrame).toBe(0n);
    expect(merged.durationFrames).toBe(BigInt(3 * SR));
    expect(merged.offsetFrames).toBe(BigInt(2 * SR));

    // Rejections:
    const one = joinCheck(split, [must(ids[0])]);
    expect(one.ok).toBe(false);
    if (!one.ok) expect(one.reason).toMatch(/two|2/i);

    const gap = edl([clip("a", "t1", 0, 1), clip("b", "t1", 2, 1)]);
    const gapCheck = joinCheck(gap, ["a", "b"]);
    expect(gapCheck.ok).toBe(false);
    if (!gapCheck.ok) expect(gapCheck.reason).toMatch(/adjacent/i);

    const differentSource = edl([
      clip("a", "t1", 0, 1),
      clip("b", "t1", 1, 1, { sourceId: "other", sourceName: "b.wav" }),
    ]);
    expect(joinCheck(differentSource, ["a", "b"]).ok).toBe(false);

    const differentStretch = edl([
      clip("a", "t1", 0, 1),
      clip("b", "t1", 1, 1),
    ]);
    differentStretch.clips[1] = {
      ...must(differentStretch.clips[1]),
      stretch: 1.5,
    };
    expect(joinCheck(differentStretch, ["a", "b"]).ok).toBe(false);

    const differentPitch = edl([
      clip("a", "t1", 0, 1),
      clip("b", "t1", 1, 1, { pitchSemitones: 2 }),
    ]);
    expect(joinCheck(differentPitch, ["a", "b"]).ok).toBe(false);

    const nonContiguous = edl([
      clip("a", "t1", 0, 1, { offsetFrames: 0n }),
      clip("b", "t1", 1, 1, {
        sourceId: "src-a",
        sourceName: "a.wav",
        offsetFrames: BigInt(2 * SR),
      }),
    ]);
    const ncCheck = joinCheck(nonContiguous, ["a", "b"]);
    expect(ncCheck.ok).toBe(false);
    if (!ncCheck.ok) expect(ncCheck.reason).toMatch(/offset|contigu/i);

    const crossTrack = edl([clip("a", "t1", 0, 1), clip("b", "t2", 1, 1)]);
    expect(joinCheck(crossTrack, ["a", "b"]).ok).toBe(false);
    // Invalid join leaves the EDL unchanged.
    expect(joinClips(crossTrack, ["a", "b"])).toBe(crossTrack);
  });
});

describe("trim, stretch, pitch, rename", () => {
  it("trims inward and restores hidden audio up to the original file bounds", () => {
    const base = edl([clip("a", "t1", 1, 4, { offsetFrames: BigInt(2 * SR) })]);
    // Right trim inward: [1s, 3s]
    const rightIn = trimClipEdge(base, "a", "right", BigInt(3 * SR));
    assertEdlInvariants(rightIn);
    expect(rightIn.clips[0]).toMatchObject({
      startFrame: BigInt(SR),
      durationFrames: BigInt(2 * SR),
      offsetFrames: BigInt(2 * SR),
    });
    // Drag back out past original end: source ends at 10s, offset 2s => max duration 8s.
    const rightOut = trimClipEdge(rightIn, "a", "right", BigInt(30 * SR));
    expect(rightOut.clips[0]?.durationFrames).toBe(BigInt(8 * SR));
    // Offset/source never move when trimming right.
    expect(rightOut.clips[0]?.offsetFrames).toBe(BigInt(2 * SR));

    // Left trim inward: start 2s => offset 3s, duration 3s (end fixed at 5s)
    const leftIn = trimClipEdge(base, "a", "left", BigInt(2 * SR));
    assertEdlInvariants(leftIn);
    expect(leftIn.clips[0]).toMatchObject({
      startFrame: BigInt(2 * SR),
      durationFrames: BigInt(3 * SR),
      offsetFrames: BigInt(3 * SR),
    });
    // Drag left back out: hidden audio returns; cannot go past source offset 0 / timeline 0.
    const leftRestored = trimClipEdge(leftIn, "a", "left", BigInt(SR));
    expect(leftRestored.clips[0]).toMatchObject({
      startFrame: BigInt(SR),
      durationFrames: BigInt(4 * SR),
      offsetFrames: BigInt(2 * SR),
    });
    const leftMost = trimClipEdge(leftRestored, "a", "left", -BigInt(10 * SR));
    expect(leftMost.clips[0]?.startFrame).toBe(0n);
    expect(leftMost.clips[0]?.offsetFrames).toBe(BigInt(SR));
    assertEdlInvariants(leftMost);
    // Never collapses to empty/negative duration.
    const tooShort = trimClipEdge(base, "a", "right", 0n);
    expect(tooShort.clips[0]?.durationFrames).toBe(1n);
    assertEdlInvariants(tooShort);
  });

  it("stretches both edges keeping source span and pitch unchanged, and flags quality range", () => {
    const base = edl([clip("a", "t1", 0, 2)]);
    const right = stretchClipEdge(base, "a", "right", BigInt(4 * SR));
    assertEdlInvariants(right);
    expect(right.clips[0]).toMatchObject({
      startFrame: 0n,
      durationFrames: BigInt(4 * SR),
    });
    expect(right.clips[0]?.stretch).toBeCloseTo(2, 6);
    expect(right.clips[0]?.pitchSemitones).toBe(0);
    expect(isStretchOutOfQualityRange(must(right.clips[0]))).toBe(false);
    const faster = stretchClipEdge(base, "a", "right", BigInt(SR));
    expect(faster.clips[0]?.stretch).toBeCloseTo(0.5, 6);
    expect(isStretchOutOfQualityRange(must(faster.clips[0]))).toBe(false);
    const tooFast = stretchClipEdge(base, "a", "right", BigInt(SR / 4));
    expect(isStretchOutOfQualityRange(must(tooFast.clips[0]))).toBe(true);
    // Left stretch anchors the right edge.
    const left = stretchClipEdge(base, "a", "left", BigInt(SR));
    assertEdlInvariants(left);
    expect(left.clips[0]).toMatchObject({
      startFrame: BigInt(SR),
      durationFrames: BigInt(SR),
      offsetFrames: 0n,
    });
    expect(left.clips[0]?.stretch).toBeCloseTo(0.5, 6);
    // Source end remains unchanged.
    const sourceEnd = (c: Clip) =>
      sourceFrameForTimelineFrame(c, c.startFrame + c.durationFrames, SR, SR);
    expect(sourceEnd(must(right.clips[0]))).toBe(
      sourceEnd(must(base.clips[0])),
    );
    expect(sourceEnd(must(left.clips[0]))).toBe(sourceEnd(must(base.clips[0])));
  });

  it("changes pitch ±1 semitone on selected clips and renames a clip", () => {
    const base = edl([clip("a", "t1", 0, 1), clip("b", "t1", 2, 1)]);
    const up = changePitch(base, ["b"], 1);
    expect(up.clips.find((c) => c.id === "a")?.pitchSemitones).toBe(0);
    expect(up.clips.find((c) => c.id === "b")?.pitchSemitones).toBe(1);
    const down = changePitch(up, ["b"], -1);
    expect(down.clips.find((c) => c.id === "b")?.pitchSemitones).toBe(0);
    const renamed = renameClip(base, "a", "  Intro  ");
    expect(renamed.clips.find((c) => c.id === "a")?.name).toBe("Intro");
    expect(renameClip(base, "a", "   ").clips[0]?.name).toBe("a");
  });
});

describe("move with overwrite and clip selection helpers", () => {
  it("moves horizontally/vertically and eats overlapped underlying clips", () => {
    const base = edl(
      [
        clip("a", "t1", 0, 6, { offsetFrames: BigInt(SR) }),
        clip("b", "t1", 8, 2),
        clip("c", "t2", 2, 4),
      ],
      [track("t1"), track("t2")],
    );
    // Move b onto a at 3s: a split into [0,3) and [6,9)? a was [0,6):
    // new b [3,5) eats middle => a left [0,3), a right [5,6).
    const moved = moveClip(base, "b", BigInt(3 * SR), "t1");
    assertEdlInvariants(moved);
    const movedB = must(moved.clips.find((c) => c.id === "b"));
    expect(movedB.startFrame).toBe(BigInt(3 * SR));
    expect(movedB.trackId).toBe("t1");
    const aPieces = moved.clips.filter(
      (c) => c.id === "a" || c.id.startsWith("a~"),
    );
    expect(aPieces).toHaveLength(2);
    const left = must(aPieces.find((c) => c.startFrame === 0n));
    const right = must(aPieces.find((c) => c.startFrame === BigInt(5 * SR)));
    expect(left.durationFrames).toBe(BigInt(3 * SR));
    expect(right.durationFrames).toBe(BigInt(SR));
    // right piece offset advances by source mapping of 5s on original clip
    expect(right.offsetFrames).toBe(
      sourceFrameForTimelineFrame(must(base.clips[0]), BigInt(5 * SR), SR, SR),
    );

    // Move c to t1 at 5s: c becomes [5,9), overlaps b [8,10) leaving [9,10).
    const moved2 = moveClip(base, "c", BigInt(5 * SR), "t1");
    assertEdlInvariants(moved2);
    const c = must(moved2.clips.find((x) => x.id === "c"));
    expect(c.trackId).toBe("t1");
    const bAfter = must(moved2.clips.find((x) => x.id === "b"));
    expect(bAfter.startFrame).toBe(BigInt(9 * SR));
    expect(bAfter.durationFrames).toBe(BigInt(SR));
    expect(bAfter.offsetFrames).toBe(BigInt(SR));

    // Drag below tracks creates a new track holding the clip.
    const newTrack = moveClip(base, "c", BigInt(1 * SR), null);
    assertEdlInvariants(newTrack);
    expect(newTrack.tracks).toHaveLength(3);
    const created = must(newTrack.clips.find((x) => x.id === "c"));
    expect(created.trackId).toBe(newTrack.tracks[2]?.id);
    expect(newTrack.tracks[2]?.name).toBe("Track 3");
    expect(newTrack.clips.some((x) => x.trackId === "t2")).toBe(false);
  });

  it("ripple-selects clips on the same track and toggles individual clips", () => {
    const base = edl([
      clip("a", "t1", 0, 1),
      clip("b", "t1", 2, 1),
      clip("c", "t1", 4, 1),
      clip("d", "t2", 0, 1),
    ]);
    expect(selectClipRange(base, "t1", "a", "c", [])).toEqual(["a", "b", "c"]);
    expect(selectClipRange(base, "t1", "c", "a", [])).toEqual(["a", "b", "c"]);
    expect(selectClipRange(base, "t1", "b", "c", ["d"])).toEqual([
      "d",
      "b",
      "c",
    ]);
    const all = selectAllClips(base);
    expect(all.edl.selectedClipIds).toEqual(["a", "b", "c", "d"]);
  });
});

describe("clipboard, delete, ripple, silence, trim, duplicate", () => {
  it("copies a selected EDL slice without PCM and keeps source format", () => {
    const base = edl([
      clip("a", "t1", 1, 4, {
        offsetFrames: 44100n,
        sourceFormat: format(10, 44100, 2, "flac"),
      }),
    ]);
    const sel: TimeSelection = {
      startFrame: BigInt(2 * SR),
      endFrame: BigInt(4 * SR),
      trackIds: ["t1"],
    };
    const board = copySelection(base, sel, []);
    expect(board.items).toHaveLength(1);
    const item = must(board.items[0]);
    expect(item).toMatchObject({
      sourceId: "src-a",
      sourceName: "a.wav",
      offsetFrames: 88200n, // 1s clip offset + 1s into clip at 44.1k source
      durationFrames: BigInt(2 * SR),
      relativeStartFrame: 0n,
      stretch: 1,
      pitchSemitones: 0,
    });
    expect(item.sourceFormat?.format).toBe("flac");
    expect(item.sourceFormat?.sampleRate).toBe(44100);
    // No PCM arrays anywhere in the clipboard payload.
    expect(
      JSON.stringify(board, (_k: string, v: unknown): unknown =>
        typeof v === "bigint" ? String(v) : v,
      ),
    ).not.toMatch(/pcm|samples/i);
  });

  it("pastes at playhead onto another-format track referencing the same source, eating overlap", () => {
    const base = edl(
      [
        clip("a", "t1", 0, 2, {
          offsetFrames: 0n,
          sourceFormat: format(10, 48000, 2, "flac"),
        }),
      ],
      [
        track("t1", format(10, 48000, 2, "flac")),
        track("t2", format(10, 44100, 1, "mp3")),
      ],
    );
    const board = copySelection(
      base,
      { startFrame: 0n, endFrame: BigInt(2 * SR), trackIds: ["t1"] },
      [],
    );
    const target = { ...base, selectedTrackId: "t2" };
    const pasted = pasteClipboard(target, board, BigInt(SR), "t2");
    assertEdlInvariants(pasted);
    const newClip = must(pasted.clips.find((c) => c.trackId === "t2"));
    expect(newClip.startFrame).toBe(BigInt(SR));
    expect(newClip.sourceId).toBe("src-a");
    expect(newClip.sourceFormat?.sampleRate).toBe(48000);
    expect(newClip.sourceFormat?.channels).toBe(2);
    expect(newClip.id).not.toBe("a");
    expect(pasted.tracks.find((t) => t.id === "t2")?.format?.sampleRate).toBe(
      44100,
    );
  });

  it("cuts into clipboard and leaves a gap; delete leaves gap; ripple delete closes it", () => {
    const base = edl([clip("a", "t1", 1, 6)]);
    const sel: TimeSelection = {
      startFrame: BigInt(2 * SR),
      endFrame: BigInt(4 * SR),
      trackIds: ["t1"],
    };
    const cut = cutSelection(base, sel, []);
    assertEdlInvariants(cut.edl);
    expect(cut.clipboard.items).toHaveLength(1);
    expect(cut.clipboard.items[0]?.durationFrames).toBe(BigInt(2 * SR));
    const pieces = cut.edl.clips;
    expect(pieces).toHaveLength(2);
    expect(
      pieces.find((c) => c.startFrame === BigInt(SR))?.durationFrames,
    ).toBe(BigInt(SR));
    expect(
      pieces.find((c) => c.startFrame === BigInt(4 * SR))?.durationFrames,
    ).toBe(BigInt(3 * SR));
    // Paste back restores coverage on the same track at the cut start.
    const restored = pasteClipboard(
      cut.edl,
      cut.clipboard,
      BigInt(2 * SR),
      "t1",
    );
    assertEdlInvariants(restored);
    expect(
      restored.clips.some(
        (c) =>
          c.startFrame === BigInt(2 * SR) &&
          c.durationFrames === BigInt(2 * SR),
      ),
    ).toBe(true);

    const deleted = deleteSelection(base, sel, []);
    assertEdlInvariants(deleted);
    expect(
      deleted.clips.find((c) => c.startFrame === BigInt(4 * SR))?.startFrame,
    ).toBe(BigInt(4 * SR));

    const ripple = rippleDeleteSelection(base, sel, []);
    assertEdlInvariants(ripple);
    // Right piece shifts left by 2s: starts at 2s; total timeline shortened by 2s.
    const right = ripple.clips.find((c) => c.startFrame === BigInt(2 * SR));
    expect(right).toBeDefined();
    expect(right?.durationFrames).toBe(BigInt(3 * SR));
    // Source offset at timeline 4s on a clip starting at 1s = 3s into source.
    expect(right?.offsetFrames).toBe(BigInt(3 * SR));
    expect(ripple.clips).toHaveLength(2);
  });

  it("silences a range without changing source references and trims to selection", () => {
    const base = edl([
      clip("a", "t1", 0, 5, { offsetFrames: 0n }),
      clip("b", "t2", 0, 5, { offsetFrames: 0n }),
    ]);
    const sel: TimeSelection = {
      startFrame: BigInt(SR),
      endFrame: BigInt(2 * SR),
      trackIds: ["t1"],
    };
    const silenced = silenceSelection(base, sel, []);
    assertEdlInvariants(silenced);
    // t1 has gap in selection; t2 untouched; source metadata unchanged.
    expect(silenced.clips.filter((c) => c.trackId === "t1")).toHaveLength(2);
    expect(silenced.clips.find((c) => c.trackId === "t2")).toEqual(
      base.clips[1],
    );

    const trimmed = trimToSelection(base, sel, []);
    assertEdlInvariants(trimmed);
    const trimmedT1 = trimmed.clips.filter((c) => c.trackId === "t1");
    expect(trimmedT1).toHaveLength(1);
    expect(trimmedT1[0]).toMatchObject({
      trackId: "t1",
      startFrame: BigInt(SR),
      durationFrames: BigInt(SR),
      offsetFrames: BigInt(SR),
    });
    // Tracks outside the selection are untouched.
    expect(trimmed.clips.find((c) => c.trackId === "t2")).toEqual(
      base.clips[1],
    );
  });

  it("duplicates selection after itself shifting later clips, undoable via command", () => {
    const base = edl([clip("a", "t1", 1, 2), clip("b", "t1", 4, 1)]);
    const dup = duplicateSelection(base, null, ["a"]);
    assertEdlInvariants(dup);
    expect(dup.clips).toHaveLength(3);
    const clone = must(dup.clips.find((c) => c.id !== "a" && c.id !== "b"));
    expect(clone.sourceId).toBe("src-a");
    expect(clone.startFrame).toBe(BigInt(3 * SR));
    expect(clone.durationFrames).toBe(BigInt(2 * SR));
    expect(dup.clips.find((c) => c.id === "b")?.startFrame).toBe(
      BigInt(6 * SR),
    );
    // Undo command snapshot path.
    const stack = new UndoStack();
    const applied = stack.execute(
      base,
      editCommand("dup", "Duplicate", (state) =>
        duplicateSelection(state, null, ["a"]),
      ),
    );
    expect(stack.undo(applied)).toEqual(base);
  });
});

describe("phase 6 pitch/speed and track commands", () => {
  it("applies semitones/cents, speed percent (keeping source span), and voice formant as one edit", () => {
    const base = edl([clip("a", "t1", 0, 2), clip("b", "t1", 4, 2)]);
    const result = applyPitchAndSpeed(base, ["a", "b"], {
      semitones: -2,
      cents: -50,
      speedPercent: 200,
      formantCompensation: true,
    });
    assertEdlInvariants(result);
    for (const id of ["a", "b"]) {
      const c = must(result.clips.find((x) => x.id === id));
      expect(c.pitchSemitones).toBeCloseTo(-2.5, 6);
      expect(c.stretch).toBeCloseTo(0.5, 6);
      expect(c.formantCompensation).toBe(true);
      // 2s timeline at stretch 1 -> 1s at 200% speed.
      expect(c.durationFrames).toBe(BigInt(SR));
    }
    // 50% speed keeps the same source span over twice the timeline length.
    const slow = setClipSpeedPercent(base, "b", 50);
    assertEdlInvariants(slow);
    const b = must(slow.clips.find((x) => x.id === "b"));
    expect(b.stretch).toBeCloseTo(2, 6);
    expect(b.durationFrames).toBe(BigInt(4 * SR));
    expect(b.pitchSemitones).toBe(0);
  });

  it("ignores invalid speed and empty selection", () => {
    const base = edl([clip("a", "t1", 0, 2)]);
    expect(setClipSpeedPercent(base, "a", 0)).toBe(base);
    expect(setClipSpeedPercent(base, "a", Number.NaN)).toBe(base);
    expect(
      applyPitchAndSpeed(base, [], {
        semitones: 1,
        cents: 0,
        speedPercent: 100,
        formantCompensation: false,
      }),
    ).toBe(base);
  });

  it("renames, duplicates and deletes tracks undoably with clips and formats", () => {
    const base = {
      ...edl([clip("a", "t1", 0, 2), clip("b", "t2", 0, 2)]),
      selectedTrackId: "t1",
      selectedClipIds: ["a"],
    };
    const renamed = renameTrack(base, "t1", "  Voice  ");
    expect(renamed.tracks.find((t) => t.id === "t1")?.name).toBe("Voice");
    expect(renameTrack(base, "t1", "   ")).toBe(base);

    const dup = duplicateTrack(base, "t1");
    assertEdlInvariants(dup);
    expect(dup.tracks).toHaveLength(3);
    const newTrack = must(dup.tracks[1]);
    expect(newTrack.id).not.toBe("t1");
    expect(newTrack.name).toBe("t1 copy");
    expect(newTrack.format).toEqual(base.tracks[0]?.format);
    const dupClips = dup.clips.filter((c) => c.trackId === newTrack.id);
    expect(dupClips).toHaveLength(1);
    expect(dupClips[0]?.sourceId).toBe("src-a");
    expect(dupClips[0]?.id).not.toBe("a");
    expect(dup.tracks[2]?.id).toBe("t2");

    const deleted = deleteTrack(base, "t1");
    assertEdlInvariants(deleted);
    expect(deleted.tracks.map((t) => t.id)).toEqual(["t2"]);
    expect(deleted.clips.map((c) => c.id)).toEqual(["b"]);
    expect(deleted.selectedClipIds).toEqual([]);
    expect(deleted.selectedTrackId).toBe("t2");

    const stack = new UndoStack();
    const apply = (transform: (state: Edl) => Edl) =>
      stack.execute(base, editCommand("t", "Track", transform));
    expect(stack.undo(apply((s) => deleteTrack(s, "t1")))).toEqual(base);
    expect(stack.undo(apply((s) => duplicateTrack(s, "t1")))).toEqual(base);
    expect(stack.undo(apply((s) => renameTrack(s, "t1", "X")))).toEqual(base);
  });

  it("assigns fresh LRU colors to duplicated/new tracks, avoids neighbors, and keeps colors on delete", () => {
    const colors = TRACK_COLOR_PALETTE;
    const two = edl(
      [clip("a", "t1", 0, 1)],
      [
        track("t1", format(10), { color: colors[0] }),
        track("t2", format(10), { color: colors[1] }),
      ],
    );
    const dupTwo = duplicateTrack(two, "t1");
    expect(dupTwo.tracks.map((t) => t.color)).toEqual([
      colors[0],
      colors[2],
      colors[1],
    ]);

    const seven = edl(
      [],
      colors.map((color, i) => track(`t${String(i)}`, format(10), { color })),
    );
    const dupFirst = duplicateTrack(seven, "t0");
    // Red and orange (neighbors) are blocked; yellow is next in LRU order.
    expect(dupFirst.tracks[1]?.color).toBe(colors[2]);
    expect(dupFirst.tracks[1]?.color).not.toBe(seven.tracks[0]?.color);
    expect(dupFirst.tracks[0]?.color).toBe(colors[0]);

    // Appending after 7 tracks wraps: 8th red, 9th orange.
    const eight = duplicateTrack(seven, "t6");
    expect(eight.tracks[7]?.color).toBe(colors[0]);
    const ninthId = eight.tracks[7]?.id ?? "";
    const nine = duplicateTrack(eight, ninthId);
    expect(nine.tracks[8]?.color).toBe(colors[1]);

    const deleted = deleteTrack(seven, "t3");
    expect(deleted.tracks.map((t) => t.color)).toEqual(
      seven.tracks.filter((t) => t.id !== "t3").map((t) => t.color),
    );

    const moved = moveClip(two, "a", 0n, null);
    expect(moved.tracks.map((t) => t.color)).toEqual([
      colors[0],
      colors[1],
      colors[2],
    ]);
  });

  it("changes track format/rate/apply setup without touching clip source formats or timing", () => {
    const fmt = format(10, 44100, 2, "flac");
    const base = {
      ...edl(
        [clip("a", "t1", 0, 2, { sourceFormat: fmt, pitchSemitones: 0.5 })],
        [track("t1", fmt), track("t2", format(10, 48000, 1, "wav"))],
      ),
    };
    const pcm = setTrackSampleFormat(base, "t1", 24);
    expect(pcm.tracks[0]?.format).toMatchObject({
      format: "flac",
      bitDepth: 24,
    });
    const float32 = setTrackSampleFormat(pcm, "t1", 32);
    expect(float32.tracks[0]?.format).toMatchObject({
      format: "wav",
      bitDepth: 32,
    });

    const rate = setTrackSampleRate(base, "t1", 48000);
    assertEdlInvariants(rate);
    expect(rate.tracks[0]?.format?.sampleRate).toBe(48000);
    // Duration in frame units scales with the track rate; clip timing is untouched.
    expect(rate.tracks[0]?.format?.durationFrames).toBe(BigInt(10 * 48000));
    expect(rate.clips[0]?.sourceFormat).toEqual(fmt);
    expect(rate.clips[0]?.startFrame).toBe(base.clips[0]?.startFrame);
    expect(rate.clips[0]?.durationFrames).toBe(base.clips[0]?.durationFrames);
    expect(rate.clips[0]?.stretch).toBe(1);
    expect(rate.clips[0]?.pitchSemitones).toBe(0.5);

    const applied = applyTrackSetup(rate, "t1", {
      format: "mp3",
      channels: 1,
      sampleRate: 22050,
      bitDepth: null,
    });
    assertEdlInvariants(applied);
    expect(applied.tracks[0]?.format).toMatchObject({
      format: "mp3",
      channels: 1,
      sampleRate: 22050,
      bitDepth: null,
    });
    expect(applied.tracks[0]?.format?.durationFrames).toBe(BigInt(10 * 22050));
    expect(applied.tracks[1]).toEqual(rate.tracks[1]);
    expect(applied.clips[0]?.startFrame).toBe(base.clips[0]?.startFrame);
    expect(applied.clips[0]?.durationFrames).toBe(
      base.clips[0]?.durationFrames,
    );
    expect(applied.clips[0]?.pitchSemitones).toBe(0.5);
  });
});
