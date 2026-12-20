import { must, SR, format, track, clip, edl } from "./editingTestUtils";
import { describe, expect, it } from "vitest";
import type { Clip } from "../edl";
import { sourceFrameForTimelineFrame } from "../waveform";
import { assertEdlInvariants, changePitch, isStretchOutOfQualityRange, joinCheck, joinClips, renameClip, splitAtFrames, stretchClipEdge, trimClipEdge } from "./index";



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
