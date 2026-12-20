import { must, SR, format, track, clip, edl } from "./editingTestUtils";
import { describe, expect, it } from "vitest";
import type { Edl } from "../edl";
import { UndoStack } from "../edl";
import { TRACK_COLOR_PALETTE } from "../trackColors";
import { applyPitchAndSpeed, applyTrackSetup, assertEdlInvariants, copySelection, cutSelection, deleteSelection, duplicateSelection, editCommand, deleteTrack, duplicateTrack, moveClip, pasteClipboard, renameTrack, rippleDeleteSelection, setClipSpeedPercent, setTrackSampleFormat, setTrackSampleRate, silenceSelection, trimToSelection, type TimeSelection } from "./index";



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
