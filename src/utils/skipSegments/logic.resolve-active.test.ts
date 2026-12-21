import { describe, expect, it } from "vitest";
import type { SkipSegment } from "./types";
import { findSegmentAt, resolveActiveSegments, resolveLayeredSegments } from "./logic";
import { makeSegment, makeActive, idsOf } from "./logic.testUtils";

describe("resolveActiveSegments", () => {
  it("passes folder segments through when the file has none", () => {
    const folderSegment = makeSegment({
      scope: { kind: "folder", folderId: "folder-1" },
      start: 0,
      end: 10,
    });
    const result = resolveActiveSegments([], [folderSegment]);
    expect(result).toEqual([{ ...folderSegment, source: "folder" }]);
  });

  it("drops a folder segment that overlaps a file segment (file wins)", () => {
    const fileSegment = makeSegment({ start: 5, end: 25 });
    const folderSegment = makeSegment({
      scope: { kind: "folder", folderId: "folder-1" },
      start: 0,
      end: 10,
    });
    const result = resolveActiveSegments([fileSegment], [folderSegment]);
    expect(idsOf(result)).toEqual([fileSegment.id]);
    expect(result[0]?.source).toBe("file");
  });

  it("keeps a folder segment that merely touches a file segment", () => {
    const fileSegment = makeSegment({ start: 10, end: 20 });
    const folderSegment = makeSegment({
      scope: { kind: "folder", folderId: "folder-1" },
      start: 20,
      end: 30,
    });
    const result = resolveActiveSegments([fileSegment], [folderSegment]);
    expect(idsOf(result)).toEqual([fileSegment.id, folderSegment.id]);
  });

  it("merges a multi-folder chain, dropping only the overlapping part", () => {
    const fileSegment = makeSegment({ start: 5, end: 8, category: "intro" });
    const recap = makeSegment({
      scope: { kind: "folder", folderId: "folder-1" },
      start: 0,
      end: 10,
      category: "recap",
    });
    const outro = makeSegment({
      scope: { kind: "folder", folderId: "folder-2" },
      start: 10,
      end: 20,
      category: "outro",
    });
    const sponsor = makeSegment({
      scope: { kind: "folder", folderId: "folder-1" },
      start: 30,
      end: 40,
      category: "sponsor",
    });
    const result = resolveActiveSegments(
      [fileSegment],
      [sponsor, outro, recap],
    );
    expect(idsOf(result)).toEqual([fileSegment.id, outro.id, sponsor.id]);
    expect(result.map((segment) => segment.source)).toEqual([
      "file",
      "folder",
      "folder",
    ]);
  });

  it("returns the merged list in sorted order regardless of input order", () => {
    const lateFile = makeSegment({ start: 50, end: 60 });
    const earlyFile = makeSegment({ start: 40, end: 45 });
    const folder = makeSegment({
      scope: { kind: "folder", folderId: "folder-1" },
      start: 0,
      end: 5,
    });
    const result = resolveActiveSegments([lateFile, earlyFile], [folder]);
    expect(result.map((segment) => segment.start)).toEqual([0, 40, 50]);
  });

  it("does not mutate either input list", () => {
    const fileSegment = makeSegment({ start: 5, end: 8 });
    const folderSegment = makeSegment({
      scope: { kind: "folder", folderId: "folder-1" },
      start: 100,
      end: 110,
    });
    const files = [fileSegment];
    const folders = [folderSegment];
    resolveActiveSegments(files, folders);
    expect(files).toEqual([fileSegment]);
    expect(folders).toEqual([folderSegment]);
  });

  it("returns an empty list when both inputs are empty", () => {
    expect(resolveActiveSegments([], [])).toEqual([]);
  });
});

describe("resolveLayeredSegments", () => {
  function folderSegment(
    folderId: string,
    overrides: Partial<SkipSegment> = {},
  ): SkipSegment {
    return makeSegment({
      scope: { kind: "folder", folderId },
      ...overrides,
    });
  }

  it("emits file segments alone when there are no folder levels", () => {
    const intro = makeSegment({ start: 0, end: 10, category: "intro" });
    const outro = makeSegment({ start: 200, end: 220, category: "outro" });

    const result = resolveLayeredSegments([outro, intro], []);

    expect(idsOf(result)).toEqual([intro.id, outro.id]);
    expect(result.map((segment) => segment.source)).toEqual(["file", "file"]);
  });

  it("lets the nearest level win across three folder levels", () => {
    const direct = folderSegment("S01", { start: 20, end: 30 });
    const series = folderSegment("series", { start: 20, end: 30 });
    const library = folderSegment("library", { start: 20, end: 30 });

    const result = resolveLayeredSegments([], [[direct], [series], [library]]);

    // All three cover the same range; only the closest folder is emitted.
    expect(idsOf(result)).toEqual([direct.id]);
    expect(result[0]?.source).toBe("folder");
  });

  it("keeps a farther segment when it only partially overlaps nothing", () => {
    const direct = folderSegment("S01", { start: 10, end: 20 });
    const series = folderSegment("series", { start: 30, end: 40 });

    const result = resolveLayeredSegments([], [[direct], [series]]);

    expect(idsOf(result)).toEqual([direct.id, series.id]);
  });

  // A1: turning a segment off states "there is nothing to skip here", so the
  // range stays claimed and the ancestor's coarser segment must not fill in.
  it("keeps a disabled nearer segment blocking its ancestor (A1)", () => {
    const disabledNear = folderSegment("S01", {
      start: 10,
      end: 20,
      enabled: false,
    });
    const grandparent = folderSegment("series", { start: 10, end: 20 });

    const result = resolveLayeredSegments([], [[disabledNear], [grandparent]]);

    expect(result).toEqual([]);
  });

  it("still emits the file segment over a disabled nearer folder segment", () => {
    const fileSegment = makeSegment({ start: 10, end: 20 });
    const disabledNear = folderSegment("S01", {
      start: 10,
      end: 20,
      enabled: false,
    });

    const result = resolveLayeredSegments([fileSegment], [[disabledNear]]);

    expect(idsOf(result)).toEqual([fileSegment.id]);
    expect(result[0]?.source).toBe("file");
  });

  it("does not emit a disabled segment, but other ranges still resolve", () => {
    const disabled = folderSegment("S01", {
      start: 10,
      end: 20,
      enabled: false,
    });
    const elsewhere = folderSegment("S01", { start: 50, end: 60 });

    const result = resolveLayeredSegments([], [[disabled, elsewhere]]);

    expect(idsOf(result)).toEqual([elsewhere.id]);
  });

  it("lets a file segment beat a nearer folder segment", () => {
    const fileSegment = makeSegment({ start: 0, end: 15 });
    const direct = folderSegment("S01", { start: 0, end: 10 });

    const result = resolveLayeredSegments([fileSegment], [[direct]]);

    expect(idsOf(result)).toEqual([fileSegment.id]);
    expect(result[0]?.source).toBe("file");
  });

  it("ignores tombstones: they neither render nor block", () => {
    const tombstonedNear = folderSegment("S01", {
      start: 10,
      end: 20,
      deleted: true,
    });
    const ancestor = folderSegment("series", { start: 10, end: 20 });
    const tombstonedFile = makeSegment({
      start: 100,
      end: 110,
      deleted: true,
    });

    const result = resolveLayeredSegments(
      [tombstonedFile],
      [[tombstonedNear], [ancestor]],
    );

    // The deleted nearer row claims nothing, so the ancestor applies.
    expect(idsOf(result)).toEqual([ancestor.id]);
  });

  it("returns the output in sorted order regardless of input order", () => {
    const late = folderSegment("S01", { start: 90, end: 100 });
    const early = folderSegment("S01", { start: 5, end: 12 });
    const fileSegment = makeSegment({ start: 40, end: 50 });

    const result = resolveLayeredSegments([fileSegment], [[late, early]]);

    expect(result.map((segment) => segment.start)).toEqual([5, 40, 90]);
  });

  it("does not mutate the input arrays", () => {
    const fileSegment = makeSegment({ start: 5, end: 10 });
    const near = folderSegment("S01", { start: 100, end: 110 });
    const far = folderSegment("series", { start: 200, end: 210 });
    const files = [fileSegment];
    const nearLevel = [near];
    const farLevel = [far];
    const levels = [nearLevel, farLevel];

    resolveLayeredSegments(files, levels);

    expect(files).toEqual([fileSegment]);
    expect(nearLevel).toEqual([near]);
    expect(farLevel).toEqual([far]);
    expect(levels).toHaveLength(2);
  });

  it("returns an empty list when every input is empty", () => {
    expect(resolveLayeredSegments([], [])).toEqual([]);
    expect(resolveLayeredSegments([], [[], []])).toEqual([]);
  });
});

describe("findSegmentAt", () => {
  it("treats the start boundary as inside", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(findSegmentAt([segment], 10)).toBe(segment);
  });

  it("treats the end boundary as outside (exclusive)", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(findSegmentAt([segment], 20)).toBeNull();
  });

  it("finds a time strictly inside", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(findSegmentAt([segment], 15)).toBe(segment);
  });

  it("returns null between segments", () => {
    const segments = [
      makeActive({ start: 10, end: 20 }),
      makeActive({ start: 30, end: 40 }),
    ];
    expect(findSegmentAt(segments, 25)).toBeNull();
  });

  it("returns null for non-finite times", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(findSegmentAt([segment], NaN)).toBeNull();
    expect(findSegmentAt([segment], Infinity)).toBeNull();
  });

  it("returns the first match so a malformed overlapping list stays deterministic", () => {
    const first = makeActive({ start: 10, end: 20 });
    const second = makeActive({ start: 10, end: 15 });
    expect(findSegmentAt([first, second], 12)).toBe(first);
  });
});
