import { describe, expect, it } from "vitest";
import type {
  ActiveSkipSegment,
  SkipAction,
  SkipCategoryActions,
  SkipSegment,
  SkipSegmentScope,
} from "./types";
import {
  AUTO_SKIP_MAX_JUMP_SECONDS,
  MIN_SEGMENT_SECONDS,
  applyChapterPrecedence,
  clampSegmentToDuration,
  decideAutoSkip,
  findChapterAt,
  findSegmentAt,
  hasOverlap,
  normalizeSegmentRange,
  resolveActiveSegments,
  resolveLayeredSegments,
  resolvePromptSegment,
  sortSegments,
  validateSegmentCandidate,
} from "./logic";
import type { SkipCandidateInput } from "./logic";

/**
 * Fixtures are built through one factory so every case states only what it is
 * about. Ids are sequential and prefixed `seg-` so a lexicographic expectation
 * is readable at the call site.
 */

let idSequence = 0;

function makeSegment(overrides: Partial<SkipSegment> = {}): SkipSegment {
  idSequence += 1;
  const scope: SkipSegmentScope = { kind: "file", trackId: "track-1" };
  return {
    id: `seg-${String(idSequence)}`,
    scope,
    start: 0,
    end: 10,
    category: "intro",
    enabled: true,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

function makeActive(overrides: Partial<SkipSegment> = {}): ActiveSkipSegment {
  return { ...makeSegment(overrides), source: "file" };
}

/** Every category on `auto`: the shipped default, and what most cases assume. */
function allActions(action: SkipAction = "auto"): SkipCategoryActions {
  return {
    intro: action,
    outro: action,
    recap: action,
    sponsor: action,
    preview: action,
    other: action,
  };
}

function makeInput(
  overrides: Partial<SkipCandidateInput> = {},
): SkipCandidateInput {
  return {
    time: 10,
    previousTime: 9.6,
    duration: 300,
    isPlaying: true,
    isFirstTick: false,
    skippedIds: [],
    suppressedIds: [],
    categoryActions: allActions(),
    ...overrides,
  };
}

function idsOf(segments: readonly SkipSegment[]): string[] {
  return segments.map((segment) => segment.id);
}

describe("normalizeSegmentRange", () => {
  it("rounds both bounds to millisecond precision", () => {
    expect(normalizeSegmentRange(1.23456, 5.67891)).toEqual({
      start: 1.235,
      end: 5.679,
    });
  });

  it("orders a reversed pair so start is never after end", () => {
    expect(normalizeSegmentRange(30, 12)).toEqual({ start: 12, end: 30 });
  });

  it("does not clamp negatives — validation owns that rule", () => {
    expect(normalizeSegmentRange(-5.1234, -1.9876)).toEqual({
      start: -5.123,
      end: -1.988,
    });
  });

  it("keeps an already-normalized range untouched", () => {
    expect(normalizeSegmentRange(10, 20)).toEqual({ start: 10, end: 20 });
  });
});

describe("hasOverlap", () => {
  it("returns false for touching endpoints (half-open intervals)", () => {
    const existing = [makeSegment({ start: 20, end: 30 })];
    expect(hasOverlap(existing, { start: 10, end: 20 })).toBe(false);
    expect(hasOverlap(existing, { start: 30, end: 40 })).toBe(false);
  });

  it("detects a partial and a contained overlap", () => {
    const existing = [makeSegment({ start: 20, end: 30 })];
    expect(hasOverlap(existing, { start: 25, end: 35 })).toBe(true);
    expect(hasOverlap(existing, { start: 21, end: 22 })).toBe(true);
  });

  it("detects an identical range", () => {
    const existing = [makeSegment({ start: 20, end: 30 })];
    expect(hasOverlap(existing, { start: 20, end: 30 })).toBe(true);
  });

  it("ignores tombstones", () => {
    const existing = [makeSegment({ start: 20, end: 30, deleted: true })];
    expect(hasOverlap(existing, { start: 20, end: 30 })).toBe(false);
  });

  it("skips the segment named by ignoreId", () => {
    const existing = [makeSegment({ id: "keep", start: 20, end: 30 })];
    expect(hasOverlap(existing, { start: 20, end: 30 }, "keep")).toBe(false);
    expect(hasOverlap(existing, { start: 20, end: 30 }, "other")).toBe(true);
  });

  it("returns false for an empty list", () => {
    expect(hasOverlap([], { start: 20, end: 30 })).toBe(false);
  });
});

describe("validateSegmentCandidate", () => {
  it("accepts a clean candidate", () => {
    expect(validateSegmentCandidate({ start: 10, end: 20 }, [])).toEqual({
      ok: true,
    });
  });

  it("rejects non-finite bounds", () => {
    expect(validateSegmentCandidate({ start: NaN, end: 20 }, [])).toEqual({
      ok: false,
      reason: "non-finite",
    });
    expect(validateSegmentCandidate({ start: 0, end: Infinity }, [])).toEqual({
      ok: false,
      reason: "non-finite",
    });
  });

  it("rejects a negative start", () => {
    expect(validateSegmentCandidate({ start: -1, end: 20 }, [])).toEqual({
      ok: false,
      reason: "negative-start",
    });
  });

  it("rejects an end that is not after the start", () => {
    expect(validateSegmentCandidate({ start: 10, end: 10 }, [])).toEqual({
      ok: false,
      reason: "end-not-after-start",
    });
    expect(validateSegmentCandidate({ start: 20, end: 10 }, [])).toEqual({
      ok: false,
      reason: "end-not-after-start",
    });
  });

  it("accepts a segment of exactly the minimum length", () => {
    expect(
      validateSegmentCandidate(
        { start: 10, end: 10 + MIN_SEGMENT_SECONDS },
        [],
      ),
    ).toEqual({ ok: true });
  });

  it("rejects a segment just under the minimum length", () => {
    expect(validateSegmentCandidate({ start: 10, end: 10.499 }, [])).toEqual({
      ok: false,
      reason: "too-short",
    });
  });

  it("rejects an end past the duration", () => {
    expect(validateSegmentCandidate({ start: 10, end: 120 }, [], 100)).toEqual({
      ok: false,
      reason: "beyond-duration",
    });
  });

  it("tolerates sub-millisecond float overshoot of the duration", () => {
    expect(
      validateSegmentCandidate({ start: 10, end: 100.0005 }, [], 100),
    ).toEqual({ ok: true });
  });

  it("skips the duration check when the duration is not usable", () => {
    expect(validateSegmentCandidate({ start: 10, end: 120 }, [], NaN)).toEqual({
      ok: true,
    });
    expect(validateSegmentCandidate({ start: 10, end: 120 }, [], 0)).toEqual({
      ok: true,
    });
    expect(validateSegmentCandidate({ start: 10, end: 120 }, [], -5)).toEqual({
      ok: true,
    });
  });

  it("rejects a candidate overlapping an existing segment", () => {
    const existing = [makeSegment({ start: 15, end: 25 })];
    expect(validateSegmentCandidate({ start: 10, end: 20 }, existing)).toEqual({
      ok: false,
      reason: "overlap",
    });
  });

  it("rejects a candidate overlapping a DISABLED segment too", () => {
    const existing = [makeSegment({ start: 15, end: 25, enabled: false })];
    expect(validateSegmentCandidate({ start: 10, end: 20 }, existing)).toEqual({
      ok: false,
      reason: "overlap",
    });
  });

  it("accepts a candidate that only touches an existing endpoint", () => {
    const existing = [makeSegment({ start: 20, end: 30 })];
    expect(validateSegmentCandidate({ start: 10, end: 20 }, existing)).toEqual({
      ok: true,
    });
    expect(validateSegmentCandidate({ start: 30, end: 40 }, existing)).toEqual({
      ok: true,
    });
  });

  it("ignores tombstones when checking overlap", () => {
    const existing = [makeSegment({ start: 15, end: 25, deleted: true })];
    expect(validateSegmentCandidate({ start: 10, end: 20 }, existing)).toEqual({
      ok: true,
    });
  });

  it("reports the earlier rule first when several would fail", () => {
    // Too short AND overlapping: the length rule is checked before overlap.
    const existing = [makeSegment({ start: 10, end: 20 })];
    expect(
      validateSegmentCandidate({ start: 10, end: 10.1 }, existing),
    ).toEqual({ ok: false, reason: "too-short" });
    // Negative AND overlapping: negative wins.
    expect(validateSegmentCandidate({ start: -1, end: 20 }, existing)).toEqual({
      ok: false,
      reason: "negative-start",
    });
  });
});

describe("sortSegments", () => {
  it("sorts by start ascending", () => {
    const late = makeSegment({ start: 30, end: 40 });
    const early = makeSegment({ start: 10, end: 20 });
    expect(idsOf(sortSegments([late, early]))).toEqual([early.id, late.id]);
  });

  it("breaks a start tie by end ascending, before category", () => {
    const longIntro = makeSegment({
      start: 10,
      end: 30,
      category: "intro",
    });
    const shortSponsor = makeSegment({
      start: 10,
      end: 20,
      category: "sponsor",
    });
    expect(idsOf(sortSegments([longIntro, shortSponsor]))).toEqual([
      shortSponsor.id,
      longIntro.id,
    ]);
  });

  it("breaks a start+end tie by canonical category order", () => {
    const sponsor = makeSegment({ start: 10, end: 20, category: "sponsor" });
    const outro = makeSegment({ start: 10, end: 20, category: "outro" });
    const intro = makeSegment({ start: 10, end: 20, category: "intro" });
    expect(idsOf(sortSegments([sponsor, outro, intro]))).toEqual([
      intro.id,
      outro.id,
      sponsor.id,
    ]);
  });

  it("breaks a full tie by id so equal rows stay deterministic", () => {
    const b = makeSegment({ id: "b", start: 10, end: 20 });
    const a = makeSegment({ id: "a", start: 10, end: 20 });
    expect(idsOf(sortSegments([b, a]))).toEqual(["a", "b"]);
  });

  it("does not mutate the input array", () => {
    const first = makeSegment({ start: 30, end: 40 });
    const second = makeSegment({ start: 10, end: 20 });
    const input = [first, second];
    sortSegments(input);
    expect(input).toEqual([first, second]);
  });

  it("returns a new empty array for an empty input", () => {
    const input: SkipSegment[] = [];
    const result = sortSegments(input);
    expect(result).toEqual([]);
    expect(result).not.toBe(input);
  });
});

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

describe("decideAutoSkip", () => {
  it("skips to the segment end on a natural entry", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(decideAutoSkip([segment], makeInput())).toEqual({
      segment,
      target: 20,
    });
  });

  it("returns null while paused, even inside a segment", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      decideAutoSkip([segment], makeInput({ isPlaying: false })),
    ).toBeNull();
  });

  it("returns null when the duration is unknown", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      decideAutoSkip([segment], makeInput({ duration: Number.NaN })),
    ).toBeNull();
    expect(decideAutoSkip([segment], makeInput({ duration: 0 }))).toBeNull();
  });

  it("returns null for a non-finite playhead", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      decideAutoSkip([segment], makeInput({ time: Number.NaN })),
    ).toBeNull();
  });

  it("returns null when the playhead is outside every segment", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(decideAutoSkip([segment], makeInput({ time: 50 }))).toBeNull();
  });

  it("skips a segment only once per track load", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      decideAutoSkip([segment], makeInput({ skippedIds: [segment.id] })),
    ).toBeNull();
    // A DIFFERENT id in the list must not block this segment.
    expect(
      decideAutoSkip([segment], makeInput({ skippedIds: ["someone-else"] })),
    ).not.toBeNull();
  });

  it("respects an undo (suppressed id)", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      decideAutoSkip([segment], makeInput({ suppressedIds: [segment.id] })),
    ).toBeNull();
  });

  it("respects a category that is not on auto", () => {
    const segment = makeActive({ start: 10, end: 20, category: "sponsor" });
    // `ask` means "offer it", which is the prompt path — never this one.
    const askOnly = allActions("ask");
    expect(
      decideAutoSkip([segment], makeInput({ categoryActions: askOnly })),
    ).toBeNull();
    // `off` means "never act" for the same reason, more strongly.
    const offOnly = allActions("off");
    expect(
      decideAutoSkip([segment], makeInput({ categoryActions: offOnly })),
    ).toBeNull();
    // ... and the same map with `sponsor` switched to auto DOES act, proving the
    // block above came from this category rather than from all of them.
    expect(
      decideAutoSkip(
        [segment],
        makeInput({
          categoryActions: { ...allActions("off"), sponsor: "auto" },
        }),
      ),
    ).not.toBeNull();
  });

  it("never seeks to or past the very end of the track", () => {
    const segment = makeActive({ start: 10, end: 20 });
    // duration - end = 0.02, inside the 0.05 end guard.
    expect(
      decideAutoSkip([segment], makeInput({ duration: 20.02 })),
    ).toBeNull();
    // Exactly 0.05 away is still refused (inclusive guard).
    expect(
      decideAutoSkip([segment], makeInput({ duration: 20.05 })),
    ).toBeNull();
    // 0.06 away is allowed.
    expect(
      decideAutoSkip([segment], makeInput({ duration: 20.06 })),
    ).not.toBeNull();
  });

  it("returns null when too little is left to be worth a jump", () => {
    const segment = makeActive({ start: 10, end: 10.4 });
    expect(decideAutoSkip([segment], makeInput({ time: 10 }))).toBeNull();
  });

  it("allows a jump with exactly the minimum remaining time", () => {
    const segment = makeActive({ start: 10, end: 10.5 });
    expect(decideAutoSkip([segment], makeInput({ time: 10 }))?.target).toBe(
      10.5,
    );
  });

  it("skips on the first tick when resuming inside a segment", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      decideAutoSkip(
        [segment],
        makeInput({ time: 15, previousTime: 0, isFirstTick: true }),
      ),
    ).toEqual({ segment, target: 20 });
  });

  it("skips when the playhead crosses into the segment naturally", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      decideAutoSkip([segment], makeInput({ time: 10.1, previousTime: 9.6 })),
    ).toEqual({ segment, target: 20 });
  });

  it("accepts a delta of exactly the jump tolerance", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      decideAutoSkip(
        [segment],
        makeInput({ time: 10 + AUTO_SKIP_MAX_JUMP_SECONDS, previousTime: 10 }),
      ),
    ).not.toBeNull();
  });

  it("refuses a delta just over the jump tolerance", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      decideAutoSkip(
        [segment],
        makeInput({
          time: 10 + AUTO_SKIP_MAX_JUMP_SECONDS + 0.001,
          previousTime: 10,
        }),
      ),
    ).toBeNull();
  });

  it("treats a large forward seek as a deliberate landing, not an entry", () => {
    const segment = makeActive({ start: 20, end: 40 });
    expect(
      decideAutoSkip([segment], makeInput({ time: 25, previousTime: 0 })),
    ).toBeNull();
  });

  it("treats a backward seek as a deliberate landing, not an entry", () => {
    const segment = makeActive({ start: 10, end: 40 });
    expect(
      decideAutoSkip([segment], makeInput({ time: 10, previousTime: 30 })),
    ).toBeNull();
  });

  it("refuses when the previous playhead is unknown and this is not the first tick", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      decideAutoSkip(
        [segment],
        makeInput({ time: 15, previousTime: Number.NaN }),
      ),
    ).toBeNull();
  });
});

describe("resolvePromptSegment", () => {
  /** The prompt path only exists for `ask`; `auto` jumps and `off` is silent. */
  const askAll = (): SkipCategoryActions => allActions("ask");
  it("returns the segment under the playhead when not suppressed", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      resolvePromptSegment([segment], 15, {
        suppressedIds: [],
        isFirstTick: false,
        isPlayable: true,
        categoryActions: askAll(),
      }),
    ).toBe(segment);
  });

  it("returns null when the user already dismissed it", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      resolvePromptSegment([segment], 15, {
        suppressedIds: [segment.id],
        isFirstTick: false,
        isPlayable: true,
        categoryActions: askAll(),
      }),
    ).toBeNull();
  });

  it("returns null outside every segment", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      resolvePromptSegment([segment], 20, {
        suppressedIds: [],
        isFirstTick: false,
        isPlayable: true,
        categoryActions: askAll(),
      }),
    ).toBeNull();
  });

  it("accepts the reserved isFirstTick flag without changing the result", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      resolvePromptSegment([segment], 15, {
        suppressedIds: [],
        isFirstTick: true,
        isPlayable: true,
        categoryActions: askAll(),
      }),
    ).toBe(segment);
  });

  it("returns null inside a segment when playback is not yet playable (A1 symmetry)", () => {
    // The playhead may be inside the range only as an interpolation of a load
    // that produced no audio; the pill must not be offered on that basis.
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      resolvePromptSegment([segment], 15, {
        suppressedIds: [],
        isFirstTick: false,
        isPlayable: false,
        categoryActions: askAll(),
      }),
    ).toBeNull();
  });

  it("lets suppression win over playability (no prompt for a dismissed range)", () => {
    const segment = makeActive({ start: 10, end: 20 });
    expect(
      resolvePromptSegment([segment], 15, {
        suppressedIds: [segment.id],
        isFirstTick: false,
        isPlayable: true,
        categoryActions: askAll(),
      }),
    ).toBeNull();
  });
});

describe("clampSegmentToDuration", () => {
  it("clamps an end past the duration", () => {
    const segment = makeSegment({ start: 10, end: 120 });
    const result = clampSegmentToDuration(segment, 60);
    expect(result.start).toBe(10);
    expect(result.end).toBe(60);
    expect(result).not.toBe(segment);
  });

  it("clamps a negative start to zero", () => {
    const segment = makeSegment({ start: -5, end: 20 });
    const result = clampSegmentToDuration(segment, 60);
    expect(result.start).toBe(0);
    expect(result.end).toBe(20);
  });

  it("clamps both bounds at once", () => {
    const segment = makeSegment({ start: -5, end: 120 });
    const result = clampSegmentToDuration(segment, 60);
    expect(result.start).toBe(0);
    expect(result.end).toBe(60);
  });

  it("returns the segment unchanged for an unusable duration", () => {
    const segment = makeSegment({ start: 10, end: 20 });
    expect(clampSegmentToDuration(segment, Number.NaN)).toBe(segment);
    expect(clampSegmentToDuration(segment, 0)).toBe(segment);
    expect(clampSegmentToDuration(segment, -10)).toBe(segment);
  });

  it("returns the segment unchanged when clamping would empty the range", () => {
    const segment = makeSegment({ start: 50, end: 70 });
    expect(clampSegmentToDuration(segment, 40)).toBe(segment);
  });

  it("keeps the identity and metadata of the row", () => {
    const segment = makeSegment({
      id: "stable",
      start: 10,
      end: 120,
      category: "sponsor",
      label: "Ad read",
    });
    const result = clampSegmentToDuration(segment, 60);
    expect(result.id).toBe("stable");
    expect(result.category).toBe("sponsor");
    expect(result.label).toBe("Ad read");
    expect(result.scope).toEqual(segment.scope);
  });
});

describe("applyChapterPrecedence", () => {
  /** A classified chapter; `kind` is the only field that gates suppression. */
  function chapter(
    start: number,
    end: number,
    kind: string | null = "intro",
  ): { title: string; start: number; end: number; kind: string | null } {
    return { title: `Chapter @${String(start)}`, start, end, kind };
  }

  it("suppresses nothing when there are no chapters", () => {
    const file = makeActive({ start: 10, end: 20 });
    const result = applyChapterPrecedence([file], []);

    expect(result.active).toEqual([file]);
    expect(result.suppressed).toEqual([]);
  });

  it("suppresses a FILE segment a chapter covers", () => {
    const file = makeActive({ id: "file-1", start: 10, end: 20 });
    const result = applyChapterPrecedence([file], [chapter(5, 25)]);

    expect(result.active).toEqual([]);
    expect(result.suppressed).toHaveLength(1);
    expect(result.suppressed[0]?.segment.id).toBe("file-1");
    expect(result.suppressed[0]?.reason).toBe("chapter-metadata");
    expect(result.suppressed[0]?.chapter).toEqual({
      title: "Chapter @5",
      start: 5,
      end: 25,
    });
  });

  it("suppresses a FOLDER segment just the same (metadata outranks every level)", () => {
    const folder: ActiveSkipSegment = {
      ...makeSegment({ id: "folder-1", start: 30, end: 40 }),
      source: "folder",
    };
    const result = applyChapterPrecedence(
      [folder],
      [chapter(0, 60, "sponsor")],
    );

    expect(result.active).toEqual([]);
    expect(result.suppressed.map((entry) => entry.segment.id)).toEqual([
      "folder-1",
    ]);
  });

  it("suppresses a file segment AND a folder segment that both overlap", () => {
    const file = makeActive({ id: "file-1", start: 10, end: 20 });
    const folder: ActiveSkipSegment = {
      ...makeSegment({ id: "folder-1", start: 30, end: 40 }),
      source: "folder",
    };
    const result = applyChapterPrecedence([file, folder], [chapter(0, 100)]);

    expect(result.active).toEqual([]);
    expect(result.suppressed.map((entry) => entry.segment.id).sort()).toEqual([
      "file-1",
      "folder-1",
    ]);
  });

  it("suppresses NEITHER when the chapter and the segments do not overlap", () => {
    const file = makeActive({ id: "file-1", start: 10, end: 20 });
    const folder: ActiveSkipSegment = {
      ...makeSegment({ id: "folder-1", start: 30, end: 40 }),
      source: "folder",
    };
    const result = applyChapterPrecedence(
      [file, folder],
      [chapter(50, 60), chapter(80, 90)],
    );

    expect(result.active.map((segment) => segment.id)).toEqual([
      "file-1",
      "folder-1",
    ]);
    expect(result.suppressed).toEqual([]);
  });

  it("does not suppress on a touching endpoint (half-open, like every other range)", () => {
    const file = makeActive({ id: "file-1", start: 20, end: 30 });
    const result = applyChapterPrecedence([file], [chapter(10, 20)]);

    expect(result.active.map((segment) => segment.id)).toEqual(["file-1"]);
    expect(result.suppressed).toEqual([]);
  });

  it("a part-overlapping chapter still suppresses the WHOLE segment (no trim)", () => {
    const file = makeActive({ id: "file-1", start: 10, end: 40 });
    const result = applyChapterPrecedence([file], [chapter(35, 50)]);

    // A trimmed result would leave a range the user never drew.
    expect(result.active).toEqual([]);
    expect(result.suppressed[0]?.segment).toBe(file);
  });

  it("a main-content chapter (kind null) never suppresses", () => {
    const file = makeActive({ id: "file-1", start: 10, end: 20 });
    const result = applyChapterPrecedence([file], [chapter(0, 100, null)]);

    // `Parte A` is main content: it is not a competing claim about skipping.
    expect(result.active.map((segment) => segment.id)).toEqual(["file-1"]);
    expect(result.suppressed).toEqual([]);
  });

  it("suppresses only the overlapping segment when a sibling survives", () => {
    const inside = makeActive({ id: "inside", start: 10, end: 20 });
    const outside = makeActive({ id: "outside", start: 40, end: 50 });
    const result = applyChapterPrecedence(
      [inside, outside],
      [chapter(5, 25, "intro")],
    );

    expect(result.active.map((segment) => segment.id)).toEqual(["outside"]);
    expect(result.suppressed.map((entry) => entry.segment.id)).toEqual([
      "inside",
    ]);
  });

  it("never MUTATES the input or the segment objects it reports", () => {
    const file = makeActive({
      id: "file-1",
      start: 10,
      end: 20,
      enabled: true,
    });
    const input = [file];

    const result = applyChapterPrecedence(input, [chapter(0, 100)]);

    // The row is the user's data: suppression is a view-time verdict, so the
    // object must come back byte-identical and still enabled.
    expect(input).toEqual([file]);
    expect(file.enabled).toBe(true);
    expect(file.start).toBe(10);
    expect(result.suppressed[0]?.segment).toBe(file);
  });
});

describe("findChapterAt", () => {
  function chapter(title: string, start: number, end: number) {
    return { title, start, end };
  }

  it("returns the chapter containing the instant (half-open)", () => {
    const chapters = [chapter("A", 0, 10), chapter("B", 10, 20)];

    expect(findChapterAt(chapters, 0)?.title).toBe("A");
    expect(findChapterAt(chapters, 9.999)?.title).toBe("A");
    // The instant a chapter ends belongs to the NEXT one, never both.
    expect(findChapterAt(chapters, 10)?.title).toBe("B");
    expect(findChapterAt(chapters, 20)).toBeNull();
  });

  it("returns null for a non-finite time (a media clock mid-load reports NaN)", () => {
    const chapters = [chapter("A", 0, 10)];
    expect(findChapterAt(chapters, Number.NaN)).toBeNull();
    expect(findChapterAt(chapters, Number.POSITIVE_INFINITY)).toBeNull();
  });

  it("returns null for an empty list", () => {
    expect(findChapterAt([], 5)).toBeNull();
  });
});
