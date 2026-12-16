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

  it("selects a track", () => {
    const before = sampleEdl();
    const after = selectTrackCommand("t2").apply(before);
    expect(after.selectedTrackId).toBe("t2");
    expect(before.selectedTrackId).toBeNull();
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
