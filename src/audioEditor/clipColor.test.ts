import { describe, expect, it } from "vitest";
import { UndoStack, createEdl, type Clip, type Edl, type Track } from "./edl";
import {
  applyPitchAndSpeed,
  changePitch,
  copySelection,
  cutSelection,
  deleteSelection,
  duplicateSelection,
  duplicateTrack,
  editCommand,
  joinCheck,
  joinClips,
  moveClip,
  pasteClipboard,
  renameClip,
  rippleDeleteSelection,
  setClipSpeedPercent,
  silenceSelection,
  splitAtFrames,
  stretchClipEdge,
  trimClipEdge,
  trimToSelection,
} from "./editing";
import { buildEpisodeEdl } from "./project";
import { createSampleEdl } from "./sampleProject";
import { TRACK_COLOR_PALETTE } from "./trackColors";
import {
  createProjectDocument,
  parseProjectDocument,
  projectDocumentToState,
} from "./projectStore";
import type { EpisodeFile } from "./episodeScan";
import type { OpenSourceInfo } from "./native";

const SR = 48000;
const RED = TRACK_COLOR_PALETTE[0];
const ORANGE = TRACK_COLOR_PALETTE[1];
const YELLOW = TRACK_COLOR_PALETTE[2];
const BLUE = TRACK_COLOR_PALETTE[4];

function makeTrack(id: string, color: string): Track {
  return { id, name: id, volumeDb: 0, muted: false, solo: false, color };
}

function makeClip(
  id: string,
  trackId: string,
  color: string,
  patch: Partial<Clip> = {},
): Clip {
  return {
    id,
    name: id,
    sourceName: `${id}.wav`,
    sourceId: `src-${id}`,
    trackId,
    color,
    startFrame: 0n,
    durationFrames: BigInt(SR),
    offsetFrames: 0n,
    stretch: 1,
    pitchSemitones: 0,
    ...patch,
  };
}

function makeEdl(tracks: Track[], clips: Clip[]): Edl {
  return {
    sampleRate: SR,
    tracks,
    clips,
    selectedTrackId: tracks[0]?.id ?? null,
    selectedClipIds: [],
  };
}

function colorsOf(edl: Edl): string[] {
  return edl.clips.map((clip) => clip.color);
}

describe("clip source colors on creation", () => {
  const sourceFile: EpisodeFile = {
    id: "src-id",
    name: "271.flac",
    mimeType: "audio/flac",
    sizeBytes: 5000,
    md5: "md5-src",
  };
  const dubFile: EpisodeFile = {
    id: "dub-id",
    name: "271_dub.mp3",
    mimeType: "audio/mpeg",
    sizeBytes: 4000,
    md5: "md5-dub",
  };
  const sourceInfo: OpenSourceInfo = {
    sourceId: "src-id",
    format: "flac",
    channels: 2,
    sampleRate: 44100,
    bitDepth: 24,
    durationFrames: 44100 * 3,
    sizeBytes: 5000,
    md5: "md5-src",
    seekAnchors: 3,
    peaksCached: false,
  };
  const dubInfo: OpenSourceInfo = {
    sourceId: "dub-id",
    format: "mp3",
    channels: 1,
    sampleRate: 48000,
    bitDepth: null,
    durationFrames: 48000 * 4,
    sizeBytes: 4000,
    md5: "md5-dub",
    seekAnchors: 4,
    peaksCached: true,
  };

  it("buildEpisodeEdl gives each clip its source track color", () => {
    const edl = buildEpisodeEdl({
      episode: 271,
      sourceFile,
      dubFile,
      sourceInfo,
      dubInfo,
      projectSampleRate: 48000,
    });
    expect(edl.tracks.map((t) => t.color)).toEqual([RED, ORANGE]);
    expect(edl.clips.map((c) => c.color)).toEqual([RED, ORANGE]);
  });

  it("createSampleEdl gives each clip the color of its containing track", () => {
    const edl = createSampleEdl();
    expect(edl.tracks.map((t) => t.color)).toEqual([RED, ORANGE, YELLOW]);
    expect(edl.clips.map((c) => c.color)).toEqual([RED, RED, ORANGE, YELLOW]);
  });

  it("createEdl normalizes missing or invalid clip colors from the owner track or palette index", () => {
    const missing = makeClip("a", "t1", RED);
    delete (missing as Partial<Clip>).color;
    const invalid = makeClip("b", "t2", "not-a-color");
    const orphan = makeClip("c", "missing-track", ORANGE);
    delete (orphan as Partial<Clip>).color;
    const custom = makeClip("d", "t2", "#A1B2C3");
    const edl = createEdl({
      sampleRate: SR,
      tracks: [makeTrack("t1", RED), makeTrack("t2", ORANGE)],
      clips: [missing, invalid, orphan, custom],
    });
    expect(edl.clips.map((c) => c.color)).toEqual([
      RED,
      ORANGE,
      YELLOW,
      "#A1B2C3",
    ]);
  });
});

describe("clip source color survives editing", () => {
  it("keeps color through split, trim, stretch, pitch, speed and pitch+speed", () => {
    const base = makeEdl(
      [makeTrack("t1", RED), makeTrack("t2", ORANGE)],
      [makeClip("c1", "t1", RED, { color: BLUE })],
    );

    expect(colorsOf(splitAtFrames(base, [BigInt(SR / 2)]))).toEqual([
      BLUE,
      BLUE,
    ]);
    expect(colorsOf(trimClipEdge(base, "c1", "right", BigInt(SR / 2)))).toEqual(
      [BLUE],
    );
    expect(colorsOf(trimClipEdge(base, "c1", "left", BigInt(SR / 2)))).toEqual([
      BLUE,
    ]);
    expect(
      colorsOf(stretchClipEdge(base, "c1", "right", BigInt(SR * 2))),
    ).toEqual([BLUE]);
    expect(colorsOf(changePitch(base, ["c1"], 3))).toEqual([BLUE]);
    expect(colorsOf(setClipSpeedPercent(base, "c1", 200))).toEqual([BLUE]);
    expect(
      colorsOf(
        applyPitchAndSpeed(base, ["c1"], {
          semitones: 2,
          cents: 0,
          speedPercent: 125,
          formantCompensation: true,
        }),
      ),
    ).toEqual([BLUE]);
    expect(colorsOf(renameClip(base, "c1", "renamed"))).toEqual([BLUE]);
  });

  it("keeps color when moving within a track and onto a different-color track", () => {
    const base = makeEdl(
      [makeTrack("t1", RED), makeTrack("t2", ORANGE)],
      [
        makeClip("c1", "t1", BLUE),
        makeClip("c2", "t1", YELLOW, {
          startFrame: BigInt(SR),
          offsetFrames: BigInt(SR),
        }),
      ],
    );
    const movedSame = moveClip(base, "c1", BigInt(SR / 2), "t1");
    expect(movedSame.clips.find((c) => c.id === "c1")?.color).toBe(BLUE);
    const movedOther = moveClip(base, "c2", BigInt(SR * 2), "t2");
    const moved = movedOther.clips.find((c) => c.id === "c2");
    expect(moved?.trackId).toBe("t2");
    expect(moved?.color).toBe(YELLOW);
  });

  it("preserves the overwritten clip color when a moved clip splits it", () => {
    const base = makeEdl(
      [makeTrack("t1", RED)],
      [
        makeClip("red", "t1", RED, { startFrame: 0n }),
        makeClip("blue", "t1", BLUE, {
          startFrame: BigInt(SR),
          offsetFrames: BigInt(SR),
        }),
      ],
    );
    const moved = moveClip(base, "red", BigInt(SR / 2), "t1");
    const blueRight = moved.clips.find(
      (c) => c.id !== "red" && c.color === BLUE,
    );
    expect(blueRight).toBeDefined();
    expect(blueRight?.startFrame).toBe(BigInt(SR + SR / 2));
    expect(moved.clips.find((c) => c.id === "red")?.color).toBe(RED);
  });

  it("keeps source colors through copy/paste/cut/duplicate and track duplication", () => {
    const base = makeEdl(
      [makeTrack("t1", RED), makeTrack("t2", ORANGE)],
      [makeClip("c1", "t1", BLUE)],
    );
    const board = copySelection(base, null, ["c1"]);
    expect(board.items[0]?.color).toBe(BLUE);
    const pasted = pasteClipboard(base, board, BigInt(0), "t2");
    const pastedClip = pasted.clips.find((c) => c.trackId === "t2");
    expect(pastedClip?.color).toBe(BLUE);

    const cut = cutSelection(
      base,
      { startFrame: BigInt(SR / 2), endFrame: BigInt(SR), trackIds: ["t1"] },
      [],
    );
    expect(cut.clipboard.items[0]?.color).toBe(BLUE);
    expect(cut.edl.clips.find((c) => c.color === BLUE)?.color).toBe(BLUE);

    const dupById = duplicateSelection(base, null, ["c1"]);
    expect(dupById.clips).toHaveLength(2);
    expect(dupById.clips.every((c) => c.color === BLUE)).toBe(true);

    const dupByRange = duplicateSelection(
      base,
      { startFrame: 0n, endFrame: BigInt(SR), trackIds: ["t1"] },
      [],
    );
    expect(dupByRange.clips.length).toBeGreaterThanOrEqual(2);
    expect(dupByRange.clips.every((c) => c.color === BLUE)).toBe(true);

    const duplicatedTrack = duplicateTrack(base, "t1");
    expect(duplicatedTrack.clips).toHaveLength(2);
    expect(duplicatedTrack.clips.every((c) => c.color === BLUE)).toBe(true);
  });

  it("keeps colors through remove/ripple/silence/trim-to-selection/insert-space splits", () => {
    const base = makeEdl(
      [makeTrack("t1", RED), makeTrack("t2", ORANGE)],
      [
        makeClip("c1", "t1", BLUE, {
          startFrame: 0n,
          durationFrames: BigInt(SR * 2),
        }),
      ],
    );
    const range = {
      startFrame: BigInt(SR / 2),
      endFrame: BigInt(SR),
      trackIds: ["t1"],
    };
    const deleted = deleteSelection(base, range, []);
    expect(deleted.clips).toHaveLength(2);
    expect(deleted.clips.every((c) => c.color === BLUE)).toBe(true);
    const ripple = rippleDeleteSelection(base, range, []);
    expect(ripple.clips).toHaveLength(2);
    expect(ripple.clips.every((c) => c.color === BLUE)).toBe(true);
    const silenced = silenceSelection(base, range, []);
    expect(silenced.clips).toHaveLength(2);
    expect(silenced.clips.every((c) => c.color === BLUE)).toBe(true);
    const trimmed = trimToSelection(base, range, []);
    expect(trimmed.clips).toHaveLength(1);
    expect(trimmed.clips[0]?.color).toBe(BLUE);

    const dupRange = duplicateSelection(
      base,
      { startFrame: 0n, endFrame: BigInt(SR / 2), trackIds: ["t1"] },
      [],
    );
    expect(dupRange.clips.length).toBeGreaterThanOrEqual(3);
    expect(dupRange.clips.every((c) => c.color === BLUE)).toBe(true);
  });
});

describe("join assigns the containing track color", () => {
  function pair(
    trackColor: string,
    firstColor: string,
    secondColor: string,
  ): Edl {
    const base = makeEdl(
      [makeTrack("t1", trackColor)],
      [
        makeClip("a", "t1", firstColor, {
          sourceId: "same-src",
          sourceName: "same.wav",
          startFrame: 0n,
          durationFrames: BigInt(SR),
          offsetFrames: 0n,
        }),
        makeClip("b", "t1", secondColor, {
          sourceId: "same-src",
          sourceName: "same.wav",
          startFrame: BigInt(SR),
          durationFrames: BigInt(SR),
          offsetFrames: BigInt(SR),
        }),
      ],
    );
    base.selectedClipIds = ["a", "b"];
    return base;
  }

  it("joins different-color clips and gives the result the containing track color", () => {
    const base = pair(ORANGE, RED, ORANGE);
    const check = joinCheck(base, ["a", "b"]);
    expect(check.ok).toBe(true);
    if (!check.ok) throw new Error("expected join to be allowed");
    expect(check.clip).toMatchObject({
      id: "a",
      trackId: "t1",
      color: ORANGE,
      startFrame: 0n,
      durationFrames: BigInt(SR * 2),
      offsetFrames: 0n,
    });
    expect(check.removedIds).toEqual(["b"]);
    const joined = joinClips(base, ["a", "b"]);
    expect(joined.clips).toHaveLength(1);
    expect(joined.clips[0]).toMatchObject({
      id: "a",
      trackId: "t1",
      color: ORANGE,
      startFrame: 0n,
      durationFrames: BigInt(SR * 2),
      offsetFrames: 0n,
    });
  });

  it("uses the track color even when clips share a different source color", () => {
    const base = pair(ORANGE, RED, RED);
    const check = joinCheck(base, ["a", "b"]);
    expect(check.ok).toBe(true);
    if (!check.ok) throw new Error("expected join to be allowed");
    expect(check.clip.color).toBe(ORANGE);
    expect(joinClips(base, ["a", "b"]).clips[0]?.color).toBe(ORANGE);
  });

  it("keeps the track color when clips and track already share a color", () => {
    const base = pair(RED, RED, RED);
    const check = joinCheck(base, ["a", "b"]);
    expect(check.ok).toBe(true);
    if (!check.ok) throw new Error("expected join to be allowed");
    expect(check.clip.color).toBe(RED);
    expect(check.clip.durationFrames).toBe(BigInt(SR * 2));
    expect(joinClips(base, ["a", "b"]).clips[0]?.color).toBe(RED);
  });

  it("joins three adjacent different-color clips into one clip using the track color", () => {
    const base = makeEdl(
      [makeTrack("t1", YELLOW)],
      [
        makeClip("a", "t1", RED, {
          sourceId: "same-src",
          sourceName: "same.wav",
          startFrame: 0n,
          durationFrames: BigInt(SR),
          offsetFrames: 0n,
        }),
        makeClip("b", "t1", ORANGE, {
          sourceId: "same-src",
          sourceName: "same.wav",
          startFrame: BigInt(SR),
          durationFrames: BigInt(SR),
          offsetFrames: BigInt(SR),
        }),
        makeClip("c", "t1", BLUE, {
          sourceId: "same-src",
          sourceName: "same.wav",
          startFrame: BigInt(SR * 2),
          durationFrames: BigInt(SR),
          offsetFrames: BigInt(SR * 2),
        }),
      ],
    );
    base.selectedClipIds = ["a", "b", "c"];
    const check = joinCheck(base, ["a", "b", "c"]);
    expect(check.ok).toBe(true);
    if (!check.ok) throw new Error("expected join to be allowed");
    expect(check.clip).toMatchObject({
      id: "a",
      color: YELLOW,
      durationFrames: BigInt(SR * 3),
      offsetFrames: 0n,
    });
    expect(check.removedIds).toEqual(["b", "c"]);
    const joined = joinClips(base, ["a", "b", "c"]);
    expect(joined.clips).toHaveLength(1);
    expect(joined.clips[0]?.color).toBe(YELLOW);
  });

  it("falls back to the first clip color when the containing track is missing", () => {
    const base = pair(ORANGE, RED, ORANGE);
    base.tracks = [];
    const check = joinCheck(base, ["a", "b"]);
    expect(check.ok).toBe(true);
    if (!check.ok) throw new Error("expected join to be allowed");
    expect(check.clip.color).toBe(RED);
    const joined = joinClips(base, ["a", "b"]);
    expect(joined.clips).toHaveLength(1);
    expect(joined.clips[0]?.color).toBe(RED);
  });

  it("undo restores each original clip color and redo reapplies the track color", () => {
    const base = pair(ORANGE, RED, ORANGE);
    const stack = new UndoStack();
    const joined = stack.execute(
      base,
      editCommand("join", "Join clips", (edl) => joinClips(edl, ["a", "b"])),
    );
    expect(joined.clips).toHaveLength(1);
    expect(joined.clips[0]?.color).toBe(ORANGE);
    const undone = stack.undo(joined);
    expect(undone.clips.map((c) => [c.id, c.color])).toEqual([
      ["a", RED],
      ["b", ORANGE],
    ]);
    const redone = stack.redo(undone);
    expect(redone.clips).toHaveLength(1);
    expect(redone.clips[0]?.color).toBe(ORANGE);
  });

  it("save/reload round-trip keeps the joined clip track color", () => {
    const base = pair(ORANGE, RED, ORANGE);
    const joined = joinClips(base, ["a", "b"]);
    expect(joined.clips[0]?.color).toBe(ORANGE);
    const doc = createProjectDocument({
      savedAt: 1,
      episode: null,
      edl: joined,
      view: { framesPerPixel: 600, viewStartFrame: 0n },
      playheadFrame: 0n,
      selection: null,
    });
    expect(doc.edl.clips.map((c) => c.color)).toEqual([ORANGE]);
    const parsed = parseProjectDocument(JSON.stringify(doc));
    expect(parsed.edl.clips.map((c) => c.color)).toEqual([ORANGE]);
    const state = projectDocumentToState(parsed);
    expect(state.edl.clips).toHaveLength(1);
    expect(state.edl.clips[0]?.color).toBe(ORANGE);
  });
});

describe("undo/redo restores clip colors", () => {
  it("restores original and re-split colors on undo/redo of split and move", () => {
    const base = makeEdl(
      [makeTrack("t1", RED), makeTrack("t2", ORANGE)],
      [makeClip("c1", "t1", BLUE)],
    );
    const stack = new UndoStack();
    const split = stack.execute(
      base,
      editCommand("split", "Split", (edl) =>
        splitAtFrames(edl, [BigInt(SR / 2)]),
      ),
    );
    expect(colorsOf(split)).toEqual([BLUE, BLUE]);
    const undo1 = stack.undo(split);
    expect(colorsOf(undo1)).toEqual([BLUE]);
    const redo1 = stack.redo(undo1);
    expect(colorsOf(redo1)).toEqual([BLUE, BLUE]);

    const moved = stack.execute(
      redo1,
      editCommand("move", "Move", (edl) =>
        moveClip(edl, "c1", BigInt(SR * 2), "t2"),
      ),
    );
    expect(moved.clips.find((c) => c.id === "c1")?.color).toBe(BLUE);
    const undoMoved = stack.undo(moved);
    expect(undoMoved.clips.find((c) => c.id === "c1")?.color).toBe(BLUE);
    expect(undoMoved.clips.find((c) => c.id === "c1")?.trackId).toBe("t1");
  });
});
