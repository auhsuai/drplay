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

import type {
  ActiveSkipSegment,
  SkipCategory,
  SkipCategoryActions,
  SkipSegment,
} from "./types";
import { SKIP_CATEGORY_ORDER } from "./types";

/**
 * Shortest segment worth storing or auto-skipping. Below this, the seek itself
 * (and the audible glitch around it) costs more than the content it skips.
 */
export const MIN_SEGMENT_SECONDS = 0.5;

/**
 * Largest forward playhead delta that still counts as NATURAL playback
 * progression between two ticks. A `timeupdate` tick is ~250ms, so 2s leaves
 * ample slack for a stalled event loop or a throttled background tab, while
 * still being far shorter than a purposeful seek.
 */
export const AUTO_SKIP_MAX_JUMP_SECONDS = 2;

/** Milliseconds in a second: the precision every boundary value is snapped to. */
export const MILLISECONDS_PER_SECOND = 1000;

/**
 * Float tolerance for "the end is at the duration". Media durations arrive with
 * accumulated float error, so an exact `<=` comparison rejects ranges that are
 * legitimately at the end of the track.
 */
export const DURATION_TOLERANCE_SECONDS = 0.001;

/**
 * Never auto-seek to a point this close to the track end. Seeking there would
 * race the player's own `ended` transition and can leave the UI on a track that
 * already finished; letting `ended` handle it is both simpler and correct.
 */
export const END_GUARD_SECONDS = 0.05;

function roundToMilliseconds(value: number): number {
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
function compareSegments(a: SkipSegment, b: SkipSegment): number {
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

/**
 * Merge the segments of ONE file with the segments inherited from its folders
 * into the list the player and the UI should act on.
 *
 * Folder segments apply to the whole folder subtree and are resolved by the
 * caller: this function just receives the already-collected live folder rows
 * (direct parent plus ancestors) and the file's own rows. A file segment always
 * wins any overlap — the user who marked a range for this one track has stated
 * something more specific than whoever marked the folder, and honouring the
 * folder instead would make per-file editing appear to do nothing.
 *
 * A folder segment that overlaps any file segment is dropped WHOLE rather than
 * trimmed: a partially inherited range would silently change its start or end
 * and no longer match what the user drew on the folder.
 *
 * Output is in `sortSegments` order. Tombstoned rows are the caller's
 * responsibility — pass live rows.
 */
export function resolveActiveSegments(
  fileSegments: readonly SkipSegment[],
  folderSegments: readonly SkipSegment[],
): ActiveSkipSegment[] {
  const merged: ActiveSkipSegment[] = fileSegments.map((segment) => ({
    ...segment,
    source: "file",
  }));

  for (const segment of folderSegments) {
    if (hasOverlap(fileSegments, segment)) continue;
    merged.push({ ...segment, source: "folder" });
  }

  return merged.sort(compareSegments);
}

/**
 * Resolve file segments + a NEAREST-FIRST list of folder levels into the
 * segments active for one track.
 *
 * Precedence: a segment at a nearer level wins any overlap against a farther
 * level (file > direct parent > grandparent > ... > root).
 * A1: an overlap is decided on ALL rows including DISABLED ones — a disabled
 * segment still occupies its range and blocks its ancestors — while the output
 * contains only enabled rows.
 *
 * WHY disabled rows block: switching a segment off is the user stating "there is
 * nothing to skip here", which is different from never having marked the range.
 * If the disabled row did not block, a coarser segment authored on an ancestor
 * folder would silently take its place and start skipping content the user
 * explicitly turned off. The row therefore occupies its range but is not
 * emitted, so neither the seek rail nor the auto-skip sees it.
 *
 * Nesting order is the whole point of this function versus `resolveActiveSegments`:
 * a folder segment must lose to EVERY nearer level, not only to the file's own
 * rows, otherwise a broad rule on the library root would override a precise one
 * on the series folder.
 *
 * A segment that loses (overlaps a nearer range) is dropped WHOLE rather than
 * trimmed, for the same reason as in `resolveActiveSegments`: a partially
 * inherited range would no longer match what its author drew, and its remaining
 * edges would appear out of nowhere.
 *
 * Folders are walked nearest-first over `sortSegments`-ordered levels so the tie
 * between two segments of the SAME level is deterministic, and the output is
 * returned in `sortSegments` order. Tombstoned rows never block and never
 * render. Pure: no clock, no I/O.
 */
export function resolveLayeredSegments(
  fileSegments: readonly SkipSegment[],
  folderLevelsNearestFirst: readonly (readonly SkipSegment[])[],
): ActiveSkipSegment[] {
  // Live rows only: a tombstone must not keep claiming a range, otherwise a
  // deleted folder segment would permanently shadow the file's own one.
  const liveFileSegments = fileSegments.filter(
    (segment) => segment.deleted !== true,
  );

  // Ranges already claimed by something nearer. Seeded with the file's ranges
  // because the file outranks every folder level.
  const blockers: SkipSegment[] = [...liveFileSegments];
  const merged: ActiveSkipSegment[] = liveFileSegments
    .filter((segment) => segment.enabled)
    .map((segment) => ({ ...segment, source: "file" }));

  for (const level of folderLevelsNearestFirst) {
    for (const segment of sortSegments(level)) {
      if (segment.deleted === true) continue;
      if (hasOverlap(blockers, segment)) continue;
      blockers.push(segment);
      // A disabled nearer row just claimed the range (A1) and is not emitted.
      if (!segment.enabled) continue;
      merged.push({ ...segment, source: "folder" });
    }
  }

  return merged.sort(compareSegments);
}

/**
 * One segment the file's OWN metadata outranked.
 *
 * `reason` is fixed to a literal today; it is a union so a later precedence rule
 * (a second metadata source, say) can name itself without changing the shape
 * every consumer destructures.
 */
export interface ChapterSuppression {
  segment: ActiveSkipSegment;
  /** Chapter that covers this segment's range. */
  chapter: {
    title: string;
    start: number;
    end: number;
  };
  /** Why the segment is not active. Only one cause exists today. */
  reason: "chapter-metadata";
}

export interface ChapterPrecedenceResult {
  /** Segments the player may act on, in `sortSegments` order. */
  active: ActiveSkipSegment[];
  /** Segments dropped from `active` ONLY — nothing is deleted or rewritten. */
  suppressed: ChapterSuppression[];
}

/**
 * Prefix of every chapter-derived candidate id.
 *
 * Namespaced so a chapter candidate can never collide with a stored user row:
 * those ids are `crypto.randomUUID()`, which is hex-and-dashes and can never
 * start with this prefix, and the prefix also makes a mixed list readable in a
 * log or a test failure.
 */
const CHAPTER_SEGMENT_ID_PREFIX = "chapter:";

/**
 * The stable id of the skip candidate a chapter produces.
 *
 * ## Why it is derived rather than stored
 *
 * A chapter has no id of its own: the container carries a title and a start
 * time, nothing more. The player nevertheless needs a stable identity, because
 * `skippedIds`/`suppressedIds` are keyed by id and "one jump per segment per
 * load" is enforced through them — an id that changed between ticks would let
 * the same chapter skip over and over, and one that changed between loads would
 * resurrect a dismissal.
 *
 * `trackId` + `start` + `kind` is stable for the same track across ticks (all
 * three are published once per load and never rewritten), unique per chapter in
 * practice, and readable in a failure message. `kind` is included so a
 * re-classification that changes a chapter's category is a DIFFERENT candidate:
 * the action and the toast text both come from the category, so treating it as
 * the same id would keep a stale "already dismissed" verdict for a range whose
 * treatment the user never saw.
 *
 * ## Collision behaviour
 *
 * Two chapters that share a start time in the same track and classify to the
 * same kind would produce the SAME id. That is a malformed chapter list — a
 * container cannot have two chapters starting at the same instant — and the
 * consequence is benign and local: the second one is treated as "already
 * skipped" after the first fires, so it is offered once instead of twice. The
 * alternative (mixing the array index in) would make every id shift when an
 * earlier chapter disappeared on a re-read, which is worse: dismissing one
 * chapter would then silently dismiss a different one.
 *
 * Times are snapped to milliseconds (the module's precision everywhere a value
 * crosses a boundary) so float noise from a re-read cannot mint a second id.
 */
export function chapterCandidateId(input: {
  trackId: string;
  start: number;
  kind: string | null;
}): string {
  const start = roundToMilliseconds(input.start);
  return `${CHAPTER_SEGMENT_ID_PREFIX}${input.trackId}:${String(start)}:${input.kind ?? "none"}`;
}

/** One chapter, as both the resolver and the rail receive it. */
export interface ChapterCandidateInput {
  /** Display title; carried so the prompt can name what it is offering. */
  title: string;
  start: number;
  end: number;
  /**
   * Skip category, or null for main content (never a candidate).
   *
   * Typed as a loose `string | null` because this value arrives from a Rust DTO
   * or from a cache row written by a previous build — the same reasoning as
   * `SkipSegment.category` in the stored row. It is narrowed, never asserted.
   */
  kind: string | null;
}

/**
 * Runtime vocabulary of the categories this build knows, for narrowing a
 * chapter's `kind` (which arrives as a loose string — see
 * `ChapterCandidateInput.kind`).
 */
const CHAPTER_CATEGORY_SET: ReadonlySet<string> = new Set(SKIP_CATEGORY_ORDER);

/**
 * Narrow a chapter's `kind` to a real `SkipCategory`.
 *
 * The value crosses a bridge (and a cache), so a build that adds a category, or
 * a container whose title classified into one this build does not know, can both
 * produce a string that is not in this build's vocabulary. Such a chapter is
 * DROPPED rather than coerced: `SKIP_CATEGORY_STYLE`/`SKIP_CATEGORY_LABEL_KEYS`
 * are total records over the union, so an unknown key would resolve to
 * `undefined` and the prompt would render an empty label — while guessing a
 * category would silently apply the wrong per-category action.
 *
 * A `Set<string>` rather than `SKIP_CATEGORY_ORDER.includes(kind)`: the members
 * are typed as `SkipCategory`, so `includes` would demand the very narrowing
 * this function exists to perform. A type PREDICATE keeps the narrowing honest
 * — the caller gets a `SkipCategory`, and no assertion is needed anywhere.
 */
function isChapterCategory(kind: string): kind is SkipCategory {
  return CHAPTER_CATEGORY_SET.has(kind);
}

/**
 * Turn ONE classified chapter into the skip candidate the player acts on, or
 * null when it must not become one.
 *
 * Two rejection rules, both load-bearing:
 *
 * - `kind === null` is main content ("Parte A") or "not sure". That verdict is
 *   the entire point of the classifier: a chapter with no category has no
 *   per-category action to obey, so it can neither be offered nor auto-skipped.
 *   Turning it into a candidate would skip the middle of every episode.
 * - An unusable range (`end <= start`, or any non-finite bound) cannot be
 *   entered or left, so it would only add noise to the candidate list. The
 *   chapter is dropped rather than clamped here; the duration clamp happens in
 *   the caller, which is the only layer that knows the track's length.
 *
 * The returned segment is a complete `ActiveSkipSegment`: it has to satisfy the
 * same type the user's rows do, because everything downstream (the prompt, the
 * rail's prompt anchor, the PiP DTO) is written against that shape. `scope` is
 * a file scope on the playing track — a chapter belongs to exactly one file,
 * which is precisely what that scope means. `enabled` is true because the
 * chapter IS present; `createdAt`/`updatedAt` are 0 because a chapter has never
 * been written anywhere and pretending it has a timestamp would let it be
 * compared against stored rows as if it were one.
 */
export function chapterToSkipCandidate(
  chapter: ChapterCandidateInput,
  trackId: string,
): ActiveSkipSegment | null {
  if (chapter.kind === null) return null;
  if (!isChapterCategory(chapter.kind)) return null;
  if (
    !Number.isFinite(chapter.start) ||
    !Number.isFinite(chapter.end) ||
    chapter.end <= chapter.start
  ) {
    return null;
  }

  return {
    id: chapterCandidateId({
      trackId,
      start: chapter.start,
      kind: chapter.kind,
    }),
    scope: { kind: "file", trackId },
    start: chapter.start,
    end: chapter.end,
    category: chapter.kind,
    // No user label: the chapter's own title is what the prompt should say, and
    // `label` is documented as a USER override. The title travels separately on
    // the suppression report and is not needed for the skip itself.
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
    source: "chapter",
  };
}

/**
 * Apply metadata precedence to an already-layered resolution.
 *
 * ## The rule, and why it points this way
 *
 * A chapter read out of the FILE beats every segment the user drew — on this
 * file AND on every folder above it. The reasoning is about who knows more: the
 * chapter list was written by whoever authored the release, next to the actual
 * cut points; a folder segment is a guess the user made once from memory about
 * "where the intro usually is" and then applied to a whole season. When the two
 * disagree, the timestamps embedded in the file are the better answer, and
 * letting the folder win would make the rail show a band that visibly does not
 * line up with the content.
 *
 * ## "Beats" means the chapter REPLACES the segment, not merely vetoes it
 *
 * This is the part that was wrong: dropping the user's row and adding nothing
 * left the player with an empty list, so with no user-drawn segments a file
 * full of chapters skipped nothing at all. Outranking a claim means making the
 * better claim — so every classified chapter is emitted into `active` as a
 * first-class candidate (see `chapterToSkipCandidate`) and the segment it
 * covered is removed. One list flows to the player; that is the store's
 * contract and splitting it is how the two drift.
 *
 * ## What "beats" does NOT mean
 *
 * It does NOT delete, truncate or rewrite the segment. The row stays exactly as
 * stored (a re-encode with different chapter positions must get the user's own
 * segments back), and the fact that this load dropped it is REPORTED in
 * `suppressed` so the UI can say so out loud — a segment vanishing from the rail
 * with no explanation reads as data loss.
 *
 * ## Why the whole segment, not a trim
 *
 * Same precedent as `resolveLayeredSegments`: trimming would leave edges the
 * user never drew, and a half-suppressed range is impossible to explain. Only
 * segments that actually OVERLAP a chapter are affected; a user segment in a gap
 * between chapters survives untouched.
 *
 * A `null`-kind chapter never suppresses anything and never becomes a candidate:
 * `Parte A` is main content, so a user segment over it is the user's own opinion
 * about main content and is left alone.
 */
export function applyChapterPrecedence(
  active: readonly ActiveSkipSegment[],
  chapters: readonly ChapterCandidateInput[],
  /** The playing track; part of the candidate id (see `chapterCandidateId`). */
  trackId: string,
): ChapterPrecedenceResult {
  // A chapter candidate is built only from a classified chapter, so this list
  // IS the set of competing claims. `Parte A` is not among them.
  const claims: {
    chapter: ChapterCandidateInput;
    candidate: ActiveSkipSegment;
  }[] = [];
  for (const chapter of chapters) {
    const candidate = chapterToSkipCandidate(chapter, trackId);
    if (candidate !== null) claims.push({ chapter, candidate });
  }
  if (claims.length === 0) {
    return { active: [...active], suppressed: [] };
  }

  const kept: ActiveSkipSegment[] = [];
  const suppressed: ChapterSuppression[] = [];

  for (const segment of active) {
    // Half-open overlap, same rule as `hasOverlap`: touching endpoints do not
    // conflict, so a segment starting exactly where a chapter ends survives.
    const covering = claims.find(
      (claim) =>
        segment.start < claim.chapter.end && claim.chapter.start < segment.end,
    );
    if (covering === undefined) {
      kept.push(segment);
      continue;
    }
    suppressed.push({
      segment,
      chapter: {
        title: covering.chapter.title,
        start: covering.chapter.start,
        end: covering.chapter.end,
      },
      reason: "chapter-metadata",
    });
  }

  // The chapters are candidates in their own right, whatever the user drew. They
  // are appended after the survivors because `sortSegments` below puts the list
  // in the module's total order anyway — the append order is not observable.
  for (const claim of claims) kept.push(claim.candidate);

  return { active: kept.sort(compareSegments), suppressed };
}

/**
 * The chapter covering `time`, or null.
 *
 * Same half-open convention as `findSegmentAt`, so a chapter ending exactly
 * where the next begins resolves to exactly one chapter per instant — which is
 * what the hover tooltip's title needs (one title, never two).
 *
 * ANY chapter matches, including `kind: null` (main content): the tooltip is a
 * positional read-out, not a skip affordance, so `Parte A` must be named there.
 * Painting is a separate decision the rail makes from `kind`.
 */
export function findChapterAt<
  T extends { title: string; start: number; end: number },
>(chapters: readonly T[], time: number): T | null {
  if (!Number.isFinite(time)) return null;
  for (const chapter of chapters) {
    if (chapter.start <= time && time < chapter.end) return chapter;
  }
  return null;
}

/**
 * The segment covering `time`, or null.
 *
 * Half-open containment: `start <= time < end`. The instant a segment ends is
 * already outside it, which is what makes back-to-back segments resolve to
 * exactly one segment per instant.
 *
 * Returns the FIRST match in list order — callers pass a sorted list
 * (`resolveActiveSegments`), so an (invalid) overlapping pair still resolves
 * deterministically. Non-finite times return null: a media clock mid-load
 * reports NaN, and NaN must never be treated as "inside".
 */
export function findSegmentAt(
  segments: readonly ActiveSkipSegment[],
  time: number,
): ActiveSkipSegment | null {
  if (!Number.isFinite(time)) return null;
  for (const segment of segments) {
    if (segment.start <= time && time < segment.end) return segment;
  }
  return null;
}

/**
 * Fit a segment into a (possibly newly known) track duration.
 *
 * Metadata can arrive late, change (a re-encode, a different stream), or be
 * missing on a folder segment authored against a longer file. Clamping keeps
 * the stored row usable without rewriting it: the markers stay inside the rail
 * instead of painting past the end.
 *
 * Returns the SAME object when there is nothing to do (unusable duration, or
 * clamping would empty the range) so callers can use identity to skip work; the
 * caller filters emptied ranges out.
 */
export function clampSegmentToDuration(
  segment: SkipSegment,
  duration: number,
): SkipSegment {
  if (!Number.isFinite(duration) || duration <= 0) return segment;

  const start = Math.min(Math.max(segment.start, 0), duration);
  const end = Math.min(Math.max(segment.end, 0), duration);
  if (end <= start) return segment;

  if (start === segment.start && end === segment.end) return segment;
  return { ...segment, start, end };
}

export type SkipCandidateInput = {
  /** Playhead this tick, in seconds. */
  time: number;
  /** Playhead at the previous tick, in seconds. */
  previousTime: number;
  /** Track duration, in seconds. */
  duration: number;
  /** Whether the player is actually advancing. */
  isPlaying: boolean;
  /** True for the first tick after a track load (see A3). */
  isFirstTick: boolean;
  /** Segments already auto-skipped since this track load. */
  skippedIds: readonly string[];
  /** Segments the user undid/dismissed. */
  suppressedIds: readonly string[];
  /** Per-category action; only `auto` may jump. */
  categoryActions: SkipCategoryActions;
};

export type SkipDecision = { segment: ActiveSkipSegment; target: number };

/**
 * Decide whether the playhead should be auto-skipped right now, and where to.
 *
 * The guards are cheap-to-expensive in the order the caller's state can
 * invalidate them, and every one of them is load-bearing:
 *
 * - Not playing → no jump. Seeking while paused (or while scrubbing) fights the
 *   user's own drag and can bounce the playhead out of the segment they are
 *   inspecting.
 * - Unknown duration → no jump. Provenance of "near the end" is meaningless.
 * - Already skipped this load → no jump. Auto-skip happens at most ONCE per
 *   track load, otherwise a user who deliberately seeks back into an intro has
 *   their seek undone forever.
 * - Suppressed → no jump. The user pressed Undo.
 * - The category is not on `auto` → no jump. `off` means "do not act", and
 *   `ask` means "offer it", which is the prompt path, not this one.
 *
 * A3 (never LAND on the very end): the destination is clamped to
 * `duration - END_GUARD_SECONDS`, because seeking to the very end races the
 * player's own `ended` transition and can leave the UI showing a finished track
 * as current. The clamp adjusts the DESTINATION only — it never cancels the
 * skip. Cancelling it used to be the behaviour, and it made a next-episode
 * preview (which ends at the end of the file, i.e. always inside the guard)
 * unskippable: the one chapter a user most wants skipped was the one chapter the
 * guard obeyed. Clamping is the better reading of the request, too: "skip the
 * preview" is satisfied by "stop just before the end"; leaving it playing is not
 * a smaller skip, it is a refusal.
 *
 * A4 (only skip a NATURAL entry): the skip fires on the tick where the playhead
 * has just crossed into the segment during normal playback. `isFirstTick`
 * covers the resume/start case — loading a track straight into an intro must
 * still skip, and there is no previous playhead to compare. Otherwise the
 * forward delta must be non-negative and at most
 * `AUTO_SKIP_MAX_JUMP_SECONDS`. A backward seek, a large forward seek, or an
 * unknown previous playhead all mean "the user chose to be here": they are
 * inspecting or resuming deliberately, so no jump. DO NOT "simplify" this to a
 * plain containment check — that version snatches the playhead away every time
 * someone scrubs into an intro to look at it.
 *
 * The remaining time (clamped target minus playhead) shorter than
 * `MIN_SEGMENT_SECONDS` is not worth a seek.
 *
 * Returns `{ segment, target }` where `target` is the clamped destination; the
 * caller performs the seek and records `segment.id` in `skippedIds`.
 */
export function decideAutoSkip(
  segments: readonly ActiveSkipSegment[],
  input: SkipCandidateInput,
): SkipDecision | null {
  // Boolean-typed, so a negated check is equivalent to `!== true` and is what
  // the repo's lint config requires.
  if (!input.isPlaying) return null;
  if (!Number.isFinite(input.duration) || input.duration <= 0) return null;
  if (!Number.isFinite(input.time)) return null;

  const segment = findSegmentAt(segments, input.time);
  if (segment === null) return null;

  if (input.skippedIds.includes(segment.id)) return null;
  if (input.suppressedIds.includes(segment.id)) return null;
  // Only `auto` acts on its own. Read per category, not globally: the whole
  // point of the tri-state is that a user can auto-skip sponsors while being
  // asked about intros (and have `other` off entirely).
  if (input.categoryActions[segment.category] !== "auto") return null;

  // A3: never LAND on the last moments of the track, but never refuse the skip
  // just because its destination is there.
  //
  // The guard used to `return null` whenever `segment.end >= duration -
  // END_GUARD_SECONDS`, which silently made the most common closing chapter —
  // a next-episode preview, which ends at the end of the file — impossible to
  // skip. The arithmetic on a real file: a preview ending at 1418.016 with a
  // 1418.048s duration is 0.032s from the end, i.e. inside the 0.05s window, so
  // the whole feature stood down exactly where the user had asked it to act.
  //
  // Only the DESTINATION is a problem, so only the destination is adjusted: the
  // target is clamped to `duration - END_GUARD_SECONDS` (strictly short of the
  // end, so the player's own `ended` transition is never raced) while the skip
  // itself still happens. That is also the honest reading of the user's intent:
  // they asked to skip the preview, and "stop just before the end" is precisely
  // that outcome — refusing leaves the content playing, which is what they
  // complained about. Nothing is skipped "less", either: the remaining
  // 0.032s is not content anyone can watch.
  const target = Math.min(segment.end, input.duration - END_GUARD_SECONDS);

  // A4: a jump must still be worth making.
  //
  // Measured on the CLAMPED target, and in this order — the two rules compose:
  // a segment whose declared end looks far away but whose clamped destination
  // is under `MIN_SEGMENT_SECONDS` ahead of the playhead is still not worth a
  // seek (and a playhead already past the clamp is refused for the same reason,
  // since the remainder is negative). Checking the unclamped `segment.end` here
  // would let a pointless sub-0.5s hop through.
  if (target - input.time < MIN_SEGMENT_SECONDS) return null;

  const delta = input.time - input.previousTime;
  const enteredNaturally =
    Number.isFinite(delta) && delta >= 0 && delta <= AUTO_SKIP_MAX_JUMP_SECONDS;
  // `isFirstTick` bypasses the natural-entry test entirely: after a track load
  // there is no meaningful previous playhead, and resuming INSIDE an intro must
  // still skip.
  if (!input.isFirstTick && !enteredNaturally) return null;

  return { segment, target };
}

/**
 * Manual mode's prompt selector: the segment the user should be offered right
 * now, or null.
 *
 * "Manual mode" is now per category (`ask`); a segment whose category is `auto`
 * never reaches here (the caller branches on the action first), and one whose
 * category is `off` must never be offered — offering a skip the user switched
 * off is exactly the noise `off` exists to prevent. Checking `!== "ask"` here
 * rather than at the call site keeps the rule with the function that depends on
 * it, so a second caller cannot get it wrong.
 *
 * Same half-open containment and same suppression list as auto mode, plus the
 * same "playback is real" gate.
 *
 * WHY `isPlayable` exists: auto mode has always refused to act unless the
 * player is advancing (rule A1 in `decideAutoSkip`). Manual mode had no such
 * guard, so it offered a skip on the strength of a playhead that may only be a
 * synthetic interpolation of a load that never produced audio. That asymmetry
 * is what let the pill appear — and be clicked — with nothing playing.
 *
 * Why the flag is "playable" and not "playing": manual mode must keep offering
 * its prompt while PAUSED (M4: Enter works while paused). "Playing right now"
 * would erase that contract, so callers pass "this load has real audio" — once
 * true it stays true for the load, and pause no longer matters.
 *
 * `options.isFirstTick` is accepted and deliberately UNUSED for now: the caller
 * already gates edge detection on its own first-tick flag before asking for a
 * prompt, so this function only needs "is there a segment here". It stays in the
 * signature because a later phase adds prompt edge-detection (show the prompt
 * once per entry instead of on every tick), and changing the parameter list then
 * would ripple through every caller for no behavioural reason today.
 */
export function resolvePromptSegment(
  segments: readonly ActiveSkipSegment[],
  time: number,
  options: {
    suppressedIds: readonly string[];
    isFirstTick: boolean;
    /** Playback is running. Manual mode may still offer a prompt while paused
     *  (M4), so callers pass "has real playback started" here rather than
     *  "is playing right now" — see the doc comment. */
    isPlayable: boolean;
    /** Per-category action; only `ask` produces a prompt. */
    categoryActions: SkipCategoryActions;
  },
): ActiveSkipSegment | null {
  if (!options.isPlayable) return null;
  const segment = findSegmentAt(segments, time);
  if (segment === null) return null;
  if (options.suppressedIds.includes(segment.id)) return null;
  if (options.categoryActions[segment.category] !== "ask") return null;
  return segment;
}
