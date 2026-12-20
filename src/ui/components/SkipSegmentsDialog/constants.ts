import type { SkipCategory } from "../../../utils/skipSegments/types";
import type { SegmentValidationReason } from "../../../utils/skipSegments/logic";

export const LOGGER_SOURCE = "SkipSegmentsDialog";

export const TITLE_ID = "skip-segments-title";

/** Skeleton row count while the first read is in flight (mirrors a short list). */
export const LOADING_ROWS = 3;

/** Default category for a brand-new segment: the most common use of the feature. */
export const DEFAULT_CATEGORY: SkipCategory = "intro";

export const INPUT_CLASS =
  "w-full bg-gray-100 dark:bg-[#25262a] hover:bg-gray-200/70 dark:hover:bg-[#2c2d32] focus:bg-gray-200 dark:focus:bg-[#2c2d32] text-gray-900 dark:text-white text-sm rounded-xl px-4 py-3 outline-none transition-all duration-300 placeholder:text-gray-400 dark:placeholder:text-gray-500";

/**
 * Every rejection the editor can show, mapped to its locale key.
 *
 * The six validation reasons are `SegmentValidationReason` verbatim (kebab-case
 * in logic.ts, underscored in the key), plus the two repository-only failures.
 * The `satisfies` clause keeps this exhaustive at compile time: adding a reason
 * to logic.ts without a key here is a type error, not a silent default toast.
 */
export const REASON_MESSAGE_KEY = {
  "non-finite": "skip_segments.error.non_finite",
  "negative-start": "skip_segments.error.negative_start",
  "end-not-after-start": "skip_segments.error.end_not_after_start",
  "too-short": "skip_segments.error.too_short",
  overlap: "skip_segments.error.overlap",
  "beyond-duration": "skip_segments.error.beyond_duration",
  "no-account": "skip_segments.error.no_account",
  persistence: "skip_segments.error.persistence",
} as const satisfies Record<
  SegmentValidationReason | "no-account" | "persistence",
  string
>;

export type SaveFailureReason = keyof typeof REASON_MESSAGE_KEY;
