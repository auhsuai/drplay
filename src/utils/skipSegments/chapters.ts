import type { ActiveSkipSegment, SkipCategory } from "./types";
import { SKIP_CATEGORY_ORDER } from "./types";
import { compareSegments, roundToMilliseconds } from "./validate";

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
