import { describe, expect, it } from "vitest";
import {
  UNDO_STACK_CAPACITY,
  UndoStack,
  createEdl,
  selectTrackCommand,
  setTrackMutedCommand,
  setTrackSoloCommand,
  setTrackVolumeCommand,
} from "./edl";
import type { Edl } from "./edl";
import { TRACK_COLOR_PALETTE } from "./trackColors";

function sampleEdl(): Edl {
  return createEdl({
    sampleRate: 48000,
    tracks: [
      { id: "t1", name: "271_dub", volumeDb: 0, muted: false, solo: false },
      { id: "t2", name: "272_dub", volumeDb: -3, muted: false, solo: false },
    ],
    clips: [
      {
        id: "c1",
        name: "271_dub",
        sourceName: "271_dub",
        trackId: "t1",
        startFrame: 0n,
        durationFrames: 48000n,
        offsetFrames: 0n,
      },
    ],
  });
}

describe("EDL commands apply/revert", () => {
  it("sets track volume and reverts to the previous value", () => {
    const before = sampleEdl();
    const cmd = setTrackVolumeCommand("t2", -12);
    const after = cmd.apply(before);
    expect(after.tracks[1]?.volumeDb).toBe(-12);
    expect(before.tracks[1]?.volumeDb).toBe(-3);
    expect(cmd.revert(after)).toEqual(before);
  });

  it("toggles mute and solo independently", () => {
    const before = sampleEdl();
    const muted = setTrackMutedCommand("t1", true).apply(before);
    expect(muted.tracks[0]?.muted).toBe(true);
    expect(muted.tracks[0]?.solo).toBe(false);
    const soloed = setTrackSoloCommand("t2", true).apply(muted);
    expect(soloed.tracks[1]?.solo).toBe(true);
    expect(soloed.tracks[0]?.muted).toBe(true);
  });

  it("keeps mute and solo mutually exclusive on the same track", () => {
    const base = sampleEdl();
    const soloed = setTrackSoloCommand("t1", true).apply(base);
    expect(soloed.tracks[0]).toMatchObject({ muted: false, solo: true });
    const muted = setTrackMutedCommand("t1", true).apply(soloed);
    expect(muted.tracks[0]).toMatchObject({ muted: true, solo: false });
    const soloAgain = setTrackSoloCommand("t1", true).apply(muted);
    expect(soloAgain.tracks[0]).toMatchObject({ muted: false, solo: true });
    const unsolo = setTrackSoloCommand("t1", false).apply(soloAgain);
    expect(unsolo.tracks[0]).toMatchObject({ muted: false, solo: false });
    const unmuted = setTrackMutedCommand("t1", false).apply(muted);
    expect(unmuted.tracks[0]).toMatchObject({ muted: false, solo: false });
  });

  it("keeps other tracks' solo and mute intact when toggling a track", () => {
    let edl = sampleEdl();
    edl = setTrackSoloCommand("t1", true).apply(edl);
    edl = setTrackSoloCommand("t2", true).apply(edl);
    expect(edl.tracks.map((t) => t.solo)).toEqual([true, true]);
    const muted1 = setTrackMutedCommand("t1", true).apply(edl);
    expect(muted1.tracks[0]).toMatchObject({ muted: true, solo: false });
    expect(muted1.tracks[1]).toMatchObject({ muted: false, solo: true });
    const solo1Again = setTrackSoloCommand("t1", true).apply(muted1);
    expect(solo1Again.tracks[0]).toMatchObject({ muted: false, solo: true });
    expect(solo1Again.tracks[1]).toMatchObject({ muted: false, solo: true });
    const muted2 = setTrackMutedCommand("t2", true).apply(solo1Again);
    expect(muted2.tracks[0]).toMatchObject({ muted: false, solo: true });
    expect(muted2.tracks[1]).toMatchObject({ muted: true, solo: false });
  });

  it("selects a track", () => {
    const before = sampleEdl();
    const after = selectTrackCommand("t2").apply(before);
    expect(after.selectedTrackId).toBe("t2");
    expect(before.selectedTrackId).toBeNull();
  });
});

describe("EDL track colors", () => {
  it("assigns palette colors by creation order and wraps every 7 tracks", () => {
    const tracks = Array.from({ length: 9 }, (_, i) => ({
      id: `t${String(i)}`,
      name: `t${String(i)}`,
      volumeDb: 0,
      muted: false,
      solo: false,
    }));
    const edl = createEdl({ sampleRate: 48000, tracks });
    expect(edl.tracks.map((t) => t.color)).toEqual(
      Array.from({ length: 9 }, (_, i) => TRACK_COLOR_PALETTE[i % 7]),
    );
    for (let i = 1; i < edl.tracks.length; i++) {
      expect(edl.tracks[i]?.color).not.toBe(edl.tracks[i - 1]?.color);
    }
  });

  it("keeps valid colors and falls back by track index for missing or invalid ones", () => {
    const base = { volumeDb: 0, muted: false, solo: false };
    const edl = createEdl({
      sampleRate: 48000,
      tracks: [
        { ...base, id: "a", name: "a", color: "#123abc" },
        { ...base, id: "b", name: "b", color: "not-a-color" },
        { ...base, id: "c", name: "c" },
        { ...base, id: "d", name: "d", color: TRACK_COLOR_PALETTE[4] },
      ],
    });
    expect(edl.tracks.map((t) => t.color)).toEqual([
      "#123abc",
      TRACK_COLOR_PALETTE[1],
      TRACK_COLOR_PALETTE[2],
      TRACK_COLOR_PALETTE[4],
    ]);
  });
});

describe("UndoStack", () => {
  it("executes, undoes and redoes commands", () => {
    const stack = new UndoStack();
    const s0 = sampleEdl();
    const s1 = stack.execute(s0, setTrackVolumeCommand("t1", -6));
    const s2 = stack.execute(s1, setTrackMutedCommand("t1", true));
    expect(stack.canUndo).toBe(true);
    expect(stack.undo(s2)).toEqual(s1);
    expect(stack.undo(s1)).toEqual(s0);
    expect(stack.canUndo).toBe(false);
    const redone = stack.redo(s0);
    expect(redone).toEqual(s1);
  });

  it("undoes and redoes mute/solo exclusivity as one command", () => {
    const stack = new UndoStack();
    const s0 = sampleEdl();
    const soloed = stack.execute(s0, setTrackSoloCommand("t1", true));
    const muted = stack.execute(soloed, setTrackMutedCommand("t1", true));
    expect(muted.tracks[0]).toMatchObject({ muted: true, solo: false });

    const undoneMute = stack.undo(muted);
    expect(undoneMute).toEqual(soloed);
    expect(undoneMute.tracks[0]).toMatchObject({ muted: false, solo: true });

    const redoneMute = stack.redo(undoneMute);
    expect(redoneMute.tracks[0]).toMatchObject({ muted: true, solo: false });

    const unmuted = stack.execute(
      redoneMute,
      setTrackMutedCommand("t1", false),
    );
    expect(unmuted.tracks[0]).toMatchObject({ muted: false, solo: false });
    expect(stack.undo(unmuted).tracks[0]).toMatchObject({
      muted: true,
      solo: false,
    });

    const reset = sampleEdl();
    const mutedFirst = stack.execute(reset, setTrackMutedCommand("t1", true));
    const soloedNext = stack.execute(
      mutedFirst,
      setTrackSoloCommand("t1", true),
    );
    expect(soloedNext.tracks[0]).toMatchObject({ muted: false, solo: true });
    expect(stack.undo(soloedNext).tracks[0]).toMatchObject({
      muted: true,
      solo: false,
    });
  });

  it("clears redo history on a new command", () => {
    const stack = new UndoStack();
    const s0 = sampleEdl();
    const s1 = stack.execute(s0, setTrackVolumeCommand("t1", -6));
    stack.undo(s1);
    expect(stack.canRedo).toBe(true);
    stack.execute(s0, setTrackMutedCommand("t2", true));
    expect(stack.canRedo).toBe(false);
  });

  it("keeps at least 200 undo steps and drops the oldest on overflow", () => {
    expect(UNDO_STACK_CAPACITY).toBeGreaterThanOrEqual(200);
    const stack = new UndoStack();
    let state = sampleEdl();
    for (let i = 1; i <= 205; i++) {
      state = stack.execute(state, setTrackVolumeCommand("t1", -i));
    }
    let steps = 0;
    while (stack.canUndo) {
      state = stack.undo(state);
      steps++;
    }
    expect(steps).toBe(UNDO_STACK_CAPACITY);
    // Oldest 5 steps were evicted: reverting 200 steps leaves the state after
    // command #5, not the original 0 dB state.
    expect(state.tracks[0]?.volumeDb).toBe(-5);
  });
});
