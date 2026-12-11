import type { SkipCategory, SkipSegment } from "./types";
import { SKIP_CATEGORY_ORDER } from "./types";
import {
  DURATION_TOLERANCE_SECONDS,
  MILLISECONDS_PER_SECOND,
  MIN_SEGMENT_SECONDS,
} from "./constants";

export function roundToMilliseconds(value: number): number {
  return Math.round(value * MILLISECONDS_PER_SECOND) / MILLISECONDS_PER_SECOND;
}

/** Round to millisecond precision and order the pair so start <= end. */
export function normalizeSegmentRange(
  start: number,
  end: number,
): { start: number; end: number } {
  const roundedStart = roundToMilliseconds(start);
  const roundedEnd = roundToMilliseconds(end);
  return {
    start: Math.min(roundedStart, roundedEnd),
    end: Math.max(roundedStart, roundedEnd),
  };
}

export type SegmentValidationReason =
  | "non-finite"
  | "negative-start"
  | "end-not-after-start"
  | "too-short"
  | "overlap"
  | "beyond-duration";

export type SegmentValidation =
  { ok: true } | { ok: false; reason: SegmentValidationReason };

/**
 * Overlap test shared by validation and folder/file resolution.
 *
 * Half-open `[start, end)` intersection: `candidate.start < segment.end &&
 * segment.start < candidate.end`. So `[10,20)` and `[20,30)` do NOT overlap,
 * while `[10,20)` and `[19.999,30)` do.
 *
 * Tombstoned rows (`deleted === true`) are ignored: a row the user deleted must
 * not keep blocking the range it used to occupy. `ignoreId` skips exactly one
 * segment, which is how editing an existing row re-validates without colliding
 * with itself.
 */
export function hasOverlap(
  segments: readonly SkipSegment[],
  candidate: { start: number; end: number },
  ignoreId?: string,
): boolean {
  return segments.some((segment) => {
    if (segment.deleted === true) return false;
    if (ignoreId !== undefined && segment.id === ignoreId) return false;
    return candidate.start < segment.end && segment.start < candidate.end;
  });
}

/**
 * Validate a candidate range against the track and the segments already stored
 * for it, returning a typed reason instead of throwing.
 *
 * Rules run in a fixed order so the UI can show the FIRST thing the user has to
 * fix, and so a range that fails several rules reports a stable reason:
 * non-finite bounds → negative start → end not after start → shorter than
 * `MIN_SEGMENT_SECONDS` → past the track duration → overlapping an existing
 * segment.
 *
 * Overlap uses half-open `[start, end)` intervals, so a candidate that merely
 * TOUCHES an existing boundary (`end === other.start`) is valid; only real
 * intersection is rejected. Disabled and tombstoned rows differ here: disabled
 * rows still block (they are real rows the user may re-enable), tombstones do
 * not (they are deleted).
 *
 * `duration` is optional because the player may not know it yet; when it is
 * missing, non-finite or non-positive, the duration rule is skipped rather than
 * failing the candidate.
 */
export function validateSegmentCandidate(
  candidate: { start: number; end: number },
  existing: readonly SkipSegment[],
  duration?: number,
): SegmentValidation {
  const { start, end } = candidate;

  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return { ok: false, reason: "non-finite" };
  }
  if (start < 0) {
    return { ok: false, reason: "negative-start" };
  }
  if (end <= start) {
    return { ok: false, reason: "end-not-after-start" };
  }
  if (end - start < MIN_SEGMENT_SECONDS) {
    return { ok: false, reason: "too-short" };
  }
  if (
    duration !== undefined &&
    Number.isFinite(duration) &&
    duration > 0 &&
    end > duration + DURATION_TOLERANCE_SECONDS
  ) {
    return { ok: false, reason: "beyond-duration" };
  }
  if (hasOverlap(existing, candidate)) {
    return { ok: false, reason: "overlap" };
  }
  return { ok: true };
}

/**
 * Rank a category by its canonical position, so sorting and tie-breaking are
 * one order everywhere. An unknown value (a row from a newer build, or a
 * corrupted field) sorts last instead of first: unknown-but-harmless data
 * should not jump ahead of categories the UI knows how to render.
 */
function categoryRank(category: SkipCategory): number {
  const rank = SKIP_CATEGORY_ORDER.indexOf(category);
  return rank === -1 ? SKIP_CATEGORY_ORDER.length : rank;
}

/**
 * Total order for segments: start, then end, then canonical category order,
 * then id.
 *
 * A total order matters more than it looks: this list drives both the seek-rail
 * markers and the "first match wins" lookup in `findSegmentAt`, so two equal
 * rows must not swap places between renders or between machines. `id` is the
 * final discriminator precisely because it is unique.
 */
export function compareSegments(a: SkipSegment, b: SkipSegment): number {
  if (a.start !== b.start) return a.start - b.start;
  if (a.end !== b.end) return a.end - b.end;
  const byCategory = categoryRank(a.category) - categoryRank(b.category);
  if (byCategory !== 0) return byCategory;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

/**
 * Sorted copy of `segments` in the module's total order. Never mutates the
 * input, so a React prop array or a Dexie result can be passed straight in.
 */
export function sortSegments(segments: readonly SkipSegment[]): SkipSegment[] {
  return [...segments].sort(compareSegments);
}
