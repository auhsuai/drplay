/**
 * Vocabulary for the "skip segments" feature (intro / outro / sponsor / ...).
 *
 * A skip segment is a named interval of a track the player may jump past. The
 * feature is built in phases; this module holds ONLY the shared vocabulary —
 * no I/O, no React, no Dexie — so persistence, sync, player wiring and the
 * editor UI cannot drift apart on field names or category values.
 *
 * Categories are a `const` tuple plus a derived string union instead of a
 * TypeScript `enum`: `erasableSyntaxOnly` forbids enums, and a plain string is
 * what a DB row, a sync payload and an i18n key segment all actually carry.
 *
 * Field notes that matter for later phases:
 * - `start`/`end` are SECONDS, and `end` is EXCLUSIVE. Half-open intervals are
 *   the only way "segment A ends exactly where B starts" can be represented
 *   without a one-millisecond gap or a double-covered instant.
 * - `scope` is a discriminated union so a segment cannot be attached to a file
 *   and a folder at the same time; `logic.resolveActiveSegments` merges the
 *   two lists and lets the file-scoped one win.
 * - `deleted` is the sync tombstone. Reads in this phase tolerate it; nothing
 *   here ever sets it.
 */

export const SKIP_CATEGORIES = [
  "intro",
  "outro",
  "recap",
  "sponsor",
  "preview",
  "other",
] as const;

export type SkipCategory = (typeof SKIP_CATEGORIES)[number];

/**
 * Canonical category order. Used as the deterministic tie-breaker in
 * `logic.sortSegments` and, later, as the display order of the editor's
 * category picker — one order, so a sorted list looks the same wherever it is
 * rendered.
 */
export const SKIP_CATEGORY_ORDER: readonly SkipCategory[] = SKIP_CATEGORIES;

/** Where a segment belongs: one specific file, or every file in a folder. */
export type SkipSegmentScope =
  { kind: "file"; trackId: string } | { kind: "folder"; folderId: string };

/** A stored segment, exactly as it comes out of persistence (and sync). */
export interface SkipSegment {
  id: string;
  scope: SkipSegmentScope;
  /** Seconds from the start of the track. */
  start: number;
  /** Seconds from the start of the track; EXCLUSIVE upper bound. */
  end: number;
  category: SkipCategory;
  /** Free-text override of the category label; `undefined`, never `null`. */
  label?: string | undefined;
  /** User-level on/off switch, independent of the category filter. */
  enabled: boolean;
  /** Caller-provided epoch milliseconds — this layer never reads the clock. */
  createdAt: number;
  updatedAt: number;
  /** Sync tombstone; kept as a field so a deleted row still type-checks. */
  deleted?: boolean | undefined;
}

/**
 * A segment after `resolveActiveSegments` merged the file and folder lists.
 * `source` says which list it won from, so the UI can explain WHY a segment
 * appeared on this track (and later phases can tell an inherited folder
 * segment from a per-file one when offering "remove for this file only").
 *
 * ## Why `"chapter"` is a member of this union
 *
 * The player must act on ONE list. A chapter read out of the file is a skip
 * candidate exactly like a drawn range — it competes for the same playhead
 * instant, obeys the same per-category action, the same "once per load" rule
 * and the same end-of-track guard. Modelling it as a second array the tick had
 * to merge is how the two lists drift apart (one gets a new guard, the other
 * does not), which is the bug this member prevents.
 *
 * It is still distinguishable, and that matters in two places:
 * - the rail does NOT paint a chapter candidate as a user band. A chapter's
 *   band comes from the classified chapter list, which is the only list that
 *   knows the chapter's title and which `kind: null` ones must never paint;
 * - the precedence report can name a chapter as the winner over a user row.
 */
export type ActiveSkipSegment = SkipSegment & {
  source: "file" | "folder" | "chapter";
};

/** How the player reacts to a segment: jump automatically, or only prompt. */
export const SKIP_MODES = ["auto", "manual"] as const;

export type SkipMode = (typeof SKIP_MODES)[number];

/**
 * What the player does when the playhead enters a segment of one category.
 *
 * Replaces the old pair (one global `mode` + one on/off switch per category)
 * with a single three-valued setting PER category, because the old pair could
 * only express four of the six real combinations: "this category is off, but
 * prompt me for the others" and "auto-skip sponsors, ask me about intros" were
 * both unsayable. Every combination the old pair could express is still
 * expressible, and the mapping is exact:
 *
 * - old `off` switch           → `"off"`
 * - old `manual` mode + on     → `"ask"`
 * - old `auto` mode + on       → `"auto"`
 *
 * The order of the tuple is the order of the dropdown's options, most passive
 * first: a setting that changes what playback DOES should open on the cheapest
 * answer, and "Off" is the only one that cannot interrupt anything.
 *
 * `"off"` never hides the marker: a category that is switched off still paints
 * its band, exactly like the old switch did — the setting decides whether the
 * player ACTS, not whether the data is shown.
 */
export const SKIP_ACTIONS = ["off", "ask", "auto"] as const;

export type SkipAction = (typeof SKIP_ACTIONS)[number];

/**
 * One action per category: the whole per-category preference.
 *
 * A `Record` (not a sparse list) so "this category has no setting" is
 * unrepresentable — every category always has a value, and a missing member in
 * storage is repaired against the default during hydration rather than being
 * carried around as `undefined`.
 */
export type SkipCategoryActions = Readonly<Record<SkipCategory, SkipAction>>;

/** i18n key per action, mirroring `SKIP_CATEGORY_LABEL_KEYS`' single source. */
export const SKIP_ACTION_LABEL_KEYS: Record<SkipAction, string> = {
  off: "skip_segments.action.off",
  ask: "skip_segments.action.ask",
  auto: "skip_segments.action.auto",
};

/**
 * i18n key per category. Only the KEYS live here; the human-readable labels
 * belong to the locale files (a later phase adds them). Keeping the mapping in
 * the domain layer means every surface spells the key identically and a typo
 * is a type error instead of a missing translation at runtime.
 */
export const SKIP_CATEGORY_LABEL_KEYS: Record<SkipCategory, string> = {
  intro: "skip_segments.category.intro",
  outro: "skip_segments.category.outro",
  recap: "skip_segments.category.recap",
  sponsor: "skip_segments.category.sponsor",
  preview: "skip_segments.category.preview",
  other: "skip_segments.category.other",
};

/**
 * Static Tailwind classes per category.
 *
 * These are complete literal class strings on purpose: Tailwind's scanner only
 * sees characters that literally appear in the source, so a dynamic
 * `` `bg-${hue}-400` `` would be purged from the build and the marker would
 * silently lose its color. Each role carries a light value plus a `dark:`
 * variant because the seek rail is drawn on both themes:
 * `bar` = marker fill on the seek rail, `chip` = editor chip background,
 * `dot` = the small color dot in lists.
 */
export const SKIP_CATEGORY_STYLE: Record<
  SkipCategory,
  { bar: string; chip: string; dot: string }
> = {
  intro: {
    bar: "bg-amber-400/85 dark:bg-amber-300/75",
    chip: "bg-amber-100 text-amber-900 dark:bg-amber-500/20 dark:text-amber-200",
    dot: "bg-amber-400 dark:bg-amber-300",
  },
  outro: {
    bar: "bg-violet-400/85 dark:bg-violet-300/75",
    chip: "bg-violet-100 text-violet-900 dark:bg-violet-500/20 dark:text-violet-200",
    dot: "bg-violet-400 dark:bg-violet-300",
  },
  recap: {
    bar: "bg-teal-400/85 dark:bg-teal-300/75",
    chip: "bg-teal-100 text-teal-900 dark:bg-teal-500/20 dark:text-teal-200",
    dot: "bg-teal-400 dark:bg-teal-300",
  },
  sponsor: {
    bar: "bg-red-400/85 dark:bg-red-300/75",
    chip: "bg-red-100 text-red-900 dark:bg-red-500/20 dark:text-red-200",
    dot: "bg-red-400 dark:bg-red-300",
  },
  preview: {
    bar: "bg-sky-400/85 dark:bg-sky-300/75",
    chip: "bg-sky-100 text-sky-900 dark:bg-sky-500/20 dark:text-sky-200",
    dot: "bg-sky-400 dark:bg-sky-300",
  },
  other: {
    bar: "bg-gray-400/85 dark:bg-gray-300/75",
    chip: "bg-gray-100 text-gray-900 dark:bg-gray-500/20 dark:text-gray-200",
    dot: "bg-gray-400 dark:bg-gray-300",
  },
};
