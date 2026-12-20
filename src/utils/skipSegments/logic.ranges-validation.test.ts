import { describe, expect, it } from "vitest";
import type { SkipSegment } from "./types";
import { MIN_SEGMENT_SECONDS, hasOverlap, normalizeSegmentRange, sortSegments, validateSegmentCandidate } from "./logic";
import { makeSegment, idsOf } from "./logic.testUtils";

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
