/**
 * Vocabulary for classifying a video file's EMBEDDED chapter titles.
 *
 * A video container (Matroska `Chapters`, MP4 `chpl`) stores chapters as a title
 * plus a start time; the end of a chapter is the next chapter's start. Encoders
 * write those titles by hand, in whatever language the release group speaks, so
 * the app cannot assume `Intro` / `Ending`. This module holds ONLY the shape of
 * that data and the result of classifying it — no React, no I/O, no player, no
 * store — so the reading phase (Range requests / mpv), the painting phase (seek
 * rail) and the tests all agree on field names without touching each other.
 *
 * `ChapterKind` deliberately EXCLUDES `"other"`. See `classify.ts` for the long
 * WHY: `other` is the catch-all for segments a user draws by hand, and emitting
 * it from a title classifier would paint `Parte A` — the exact bug this feature
 * exists to prevent.
 */

import { SKIP_CATEGORIES } from "../skipSegments/types";
import type { SkipCategory } from "../skipSegments/types";

/**
 * One chapter, exactly as the container carries it plus the one piece of
 * context the classifier needs.
 *
 * Field notes that matter for callers:
 * - `start`/`end` are SECONDS and `end` is EXCLUSIVE, matching the half-open
 *   `[start, end)` convention of `utils/skipSegments`. `Parte A` at 110.544 and
 *   `Parte B` at 710.543 represent "A ends exactly where B starts" with neither
 *   a gap nor a double-covered instant.
 * - `end` is normally the NEXT chapter's start; the last chapter's end is the
 *   track duration. It can be missing/equal-to-start when the container gave no
 *   duration — `end <= start` means "length unknown", not "zero-length".
 * - `duration` is the TRACK duration, not the chapter's. A chapter cannot be
 *   position-scored ("an intro cannot be in the back half") without it, so
 *   callers pass it as soon as they know it. `0`/`NaN`/`Infinity` mean unknown
 *   and must degrade gracefully: keyword matching still has to work, because
 *   the folder scan classifies chapters long before any player opened the file.
 */
export interface ChapterInput {
  /** Raw chapter title exactly as the container carries it. */
  title: string;
  /** Seconds from the start of the track. */
  start: number;
  /** Seconds from the start of the track; EXCLUSIVE upper bound. */
  end: number;
  /** Track duration in seconds; `0`/non-finite means unknown. */
  duration: number;
}

/**
 * The skip categories a chapter title can produce: everything in
 * `SkipCategory` except `other`.
 *
 * Derived with `Exclude` instead of a hand-written union so adding a category to
 * `utils/skipSegments/types` surfaces here as a compile error with a decision
 * to make, and so a stale string is impossible.
 */
export type ChapterKind = Exclude<SkipCategory, "other">;

/**
 * The same union as a RUNTIME list, for the two places that have to narrow a
 * plain string back to a `ChapterKind`: the IPC boundary (the PiP window
 * receives `kind` as a wire string and must reject an unknown value instead of
 * indexing `SKIP_CATEGORY_STYLE` with it) and any future picker.
 *
 * Derived from `SKIP_CATEGORIES` rather than written out again, so a category
 * added or removed upstream can never drift from this list — the type above
 * already guarantees the compile-time half.
 */
export const CHAPTER_KINDS: readonly ChapterKind[] = SKIP_CATEGORIES.filter(
  (category): category is ChapterKind => category !== "other",
);

/**
 * The verdict for one chapter.
 *
 * `kind: null` means "main content, or we are not sure". Both cases are the
 * same downstream decision — never paint, never skip — which is why they share
 * a value: a skip the user did not want is far more disruptive than a skip that
 * never happened. `score` and `reason` exist so a `null` is explainable in tests
 * and in a debug surface instead of being silent.
 */
export interface ChapterClassification {
  /** null = main content or unrecognised: never painted, never skipped. */
  kind: ChapterKind | null;
  /**
   * Accumulated evidence strength. The discriminator is this number, not a
   * boolean: several weak signals can be combined, and a strong one can lose to
   * a hard position veto. 0 means "nothing fired".
   */
  score: number;
  /**
   * Machine-readable breadcrumb of what fired, e.g. `"exact:ja:予告"` or
   * `"contains:en:previously on+early"`. Never user-facing prose: tests assert
   * on it and a debug surface renders it verbatim.
   */
  reason: string;
}

/**
 * One chapter title as the container stored it, keyed by language.
 *
 * Mirrors the Rust `ChapterTitle` (`src-tauri/src/chapters/mod.rs`): a Matroska
 * `ChapterAtom` may carry one display string per language, and returning all of
 * them is what lets the UI pick by its OWN locale instead of showing a Japanese
 * title to a Spanish user.
 */
export interface ChapterTitleVariant {
  title: string;
  /** Container language tag (`eng`, `pt-BR`, `jpn`); null = unnamed. */
  language: string | null;
}

/**
 * The Rust `ChapterDto` exactly as it crosses the Tauri bridge
 * (`read_chapters`), `serde(rename_all = "camelCase")`.
 *
 * Kept separate from `ChapterInput` on purpose: the CLIFF between the two is
 * where the language choice happens, and the DTO additionally carries the
 * `titles` list `ChapterInput` deliberately does not have.
 */
export interface ChapterDto {
  /** Primary title (first in file order); `titles` is what the UI picks from. */
  title: string;
  start: number;
  end: number;
  /** Track duration in seconds; `0` = unknown. */
  duration: number;
  titles: ChapterTitleVariant[];
}

/**
 * A chapter after classification: the wire data plus the verdict, in the shape
 * the seek rail, the hover tooltip and the store all consume.
 *
 * One list serves all three surfaces on purpose — the tooltip shows EVERY
 * chapter (a positional read-out), while the rail paints only the ones whose
 * `kind` is non-null (a skip affordance). Splitting them into two lists would
 * let the two drift out of sync at exactly the moment that matters (a hover
 * over a band).
 */
export interface ClassifiedChapter {
  /** Display title, already chosen for the app locale. */
  title: string;
  /** Seconds from the start of the track. */
  start: number;
  /** Seconds; EXCLUSIVE upper bound. */
  end: number;
  /** Track duration in seconds; `0` = unknown. */
  duration: number;
  /** null = main content / unrecognised: never painted, never skipped. */
  kind: ChapterKind | null;
  /** Classification evidence (see `ChapterClassification.score`). */
  score: number;
  /** Classification breadcrumb (see `ChapterClassification.reason`). */
  reason: string;
}
