import { must, SR, format, track, clip, edl } from "./editingTestUtils";
import { describe, expect, it } from "vitest";
import { UndoStack } from "../edl";
import { sourceFrameForTimelineFrame } from "../waveform";
import { assertEdlInvariants, editCommand, moveClip, selectAllClips, selectClipRange, validateEdl } from "./index";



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
