import { S, format, track, makeClip, clipNoSource, edl, item } from "./characterizationTestUtils";
import { describe, expect, it } from "vitest";
import { copySelection, cutSelection, deleteSelection, duplicateSelection, pasteClipboard, renameClip, rippleDeleteSelection, silenceSelection, trimToSelection, type TimeSelection } from "./index";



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
