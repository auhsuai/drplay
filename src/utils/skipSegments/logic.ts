// Re-export barrel: the implementation lives in ./constants, ./validate,
// ./chapters and ./decide. Add behaviour there, never in this file.

/**
 * Pure decision logic for the "skip segments" feature.
 *
 * Everything here is a pure function over plain data: no React, no Dexie, no
 * player handle, no clock. That is deliberate — the whole feature's brain
 * (which segment is under the playhead, may we jump, where to, which segment
 * wins between a file and its folder) is testable in milliseconds and cannot be
 * broken by a change in persistence or transport in a later phase.
 *
 * Two interval conventions hold for the entire module:
 * - Ranges are HALF-OPEN `[start, end)`. Touching endpoints never overlap, so
 *   "intro ends at 10, recap starts at 10" is expressible without a gap or a
 *   double-covered instant.
 * - Times are SECONDS, rounded to millisecond precision wherever a value
 *   crosses the user boundary (typed input, drag handles) so float noise from
 *   the UI cannot turn "exactly 0.5s long" into "too short".
 */

export {
  AUTO_SKIP_MAX_JUMP_SECONDS,
  DURATION_TOLERANCE_SECONDS,
  END_GUARD_SECONDS,
  MILLISECONDS_PER_SECOND,
  MIN_SEGMENT_SECONDS,
} from "./constants";

export type { SegmentValidation, SegmentValidationReason } from "./validate";
export {
  hasOverlap,
  normalizeSegmentRange,
  sortSegments,
  validateSegmentCandidate,
} from "./validate";

export type {
  ChapterCandidateInput,
  ChapterPrecedenceResult,
  ChapterSuppression,
} from "./chapters";
export {
  applyChapterPrecedence,
  chapterCandidateId,
  chapterToSkipCandidate,
  findChapterAt,
} from "./chapters";

export type { SkipCandidateInput, SkipDecision } from "./decide";
export {
  clampSegmentToDuration,
  decideAutoSkip,
  findSegmentAt,
  resolveActiveSegments,
  resolveLayeredSegments,
  resolvePromptSegment,
} from "./decide";
