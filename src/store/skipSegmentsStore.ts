/**
 * Player-side state for the "skip segments" feature.
 *
 * THREE lifetimes share this store, and conflating them is what the split
 * prevents:
 * - PER-TRACK, reset on every load: the resolved segments, the chapters read for
 *   this file, which ones already fired (A2) or were dismissed (C1), the
 *   segments dropped because the file's own metadata outranks them, and the
 *   manual-mode prompt. `resetForTrack` clears exactly these.
 * - GLOBAL PREFERENCES, kept forever: the per-category action (off / ask / auto).
 *   They are NOT account-scoped on purpose. They describe how this installation
 *   should react to segments, exactly like the tray preference
 *   (`appUiState.LS_MINIMIZE_TO_TRAY`), not what data belongs to an account —
 *   the segments themselves are already per-account in Dexie. Wiping them on
 *   logout would silently re-enable auto-skip for the next user of the machine,
 *   which is the behaviour a preference must never have.
 * - The ONE deliberate third: `chapterSuppressedSegments`. It is per-track (a
 *   chapter list belongs to a file) but it is not a user decision, so it is
 *   rebuilt by `setResolved` rather than mutated by an action.
 *
 * The store holds no clock, no I/O and no player handle: the hook decides WHEN
 * to change it, this module only records the decision. That keeps the
 * `timeupdate` path (~5/s) from touching storage and keeps the whole state
 * machine testable without jsdom timers.
 */

import { create } from "zustand";
import { captureError } from "../utils/errorLog";
import { safeLocalStorageGet, safeLocalStorageSet } from "../utils/storageKeys";
import {
  SKIP_CATEGORIES,
  SKIP_CATEGORY_ORDER,
} from "../utils/skipSegments/types";
import type {
  ActiveSkipSegment,
  SkipAction,
  SkipCategory,
  SkipCategoryActions,
} from "../utils/skipSegments/types";
import type { ClassifiedChapter } from "../utils/chapters/types";

const SOURCE = "skipSegments/store";

/**
 * Where the per-category actions live.
 *
 * ONE key holding one object, rather than a key per category: the six values
 * only mean anything together (a half-applied migration would be a preference
 * the user never chose), and one key makes "write them as a set" free.
 */
export const SKIP_ACTIONS_STORAGE_KEY = "drplay_skip_actions_v1";

/**
 * Legacy keys, read ONCE for the migration and never written again.
 *
 * Kept as exports because the migration is the only place that may reference
 * them, and a test asserting "the old choice survived" needs to seed them.
 */
export const SKIP_MODE_STORAGE_KEY = "drplay_skip_mode_v1";
export const SKIP_CATEGORIES_STORAGE_KEY = "drplay_skip_categories_v1";

/**
 * Auto is the feature's reason to exist; asking is the cautious middle, and
 * `off` is the user having switched the category off. A new install starts on
 * auto for every category, which is byte-identical to the old default
 * (`mode: "auto"` + every category enabled).
 */
const DEFAULT_ACTION: SkipAction = "auto";

const DEFAULT_ACTIONS: SkipCategoryActions = {
  intro: DEFAULT_ACTION,
  outro: DEFAULT_ACTION,
  recap: DEFAULT_ACTION,
  sponsor: DEFAULT_ACTION,
  preview: DEFAULT_ACTION,
  other: DEFAULT_ACTION,
};

/** Set form of the unions, so a stored string narrows without trusting it. */
const SKIP_CATEGORY_SET: ReadonlySet<string> = new Set(SKIP_CATEGORY_ORDER);
const SKIP_ACTION_SET: ReadonlySet<string> = new Set<SkipAction>([
  "off",
  "ask",
  "auto",
]);

function isSkipCategory(value: unknown): value is SkipCategory {
  return typeof value === "string" && SKIP_CATEGORY_SET.has(value);
}

function isSkipAction(value: unknown): value is SkipAction {
  return typeof value === "string" && SKIP_ACTION_SET.has(value);
}

interface SkipSegmentsState {
  /**
   * ONE list the player acts on: the user's layered segments PLUS a candidate
   * for every classified chapter of this file (already clamped to duration).
   *
   * Chapters live here rather than in a parallel array on purpose. The tick
   * applies the same guards — per-category action, one jump per load, the
   * end-of-track rule, the natural-entry rule — to whatever is in this list, so
   * a second array would mean every one of those guards has to be written
   * twice and would drift. A candidate that came from a chapter is marked
   * `source: "chapter"`; the rail does not paint those as user bands, because
   * the classified `chapters` list below is what knows their titles and which
   * ones (`kind: null`) must never appear at all.
   */
  segments: ActiveSkipSegment[];
  /**
   * Every chapter of the CURRENT track, classified, in container order.
   *
   * Includes `kind: null` entries on purpose: the hover tooltip is a positional
   * read-out and names every chapter, while the rail paints only the classified
   * ones. Empty until the read lands (or forever, for a file with none).
   */
  chapters: ClassifiedChapter[];
  /**
   * Segments that would have been active but were dropped because the file's
   * embedded chapter metadata covers the same range (Part D).
   *
   * Kept for two consumers: the toast that explains it once per load, and the
   * badge in the editor's row list. The rows themselves are NOT deleted or
   * mutated — see `utils/skipSegments/logic.applyChapterPrecedence`.
   */
  chapterSuppressedSegments: ActiveSkipSegment[];
  /** What the player does per category: off / ask / auto. */
  categoryActions: SkipCategoryActions;
  /** Auto-skipped since this track load (A2: at most one jump per segment). */
  skippedIds: string[];
  /** Segments the user dismissed since this track load (C1). */
  suppressedIds: string[];
  /** Segment the manual-mode prompt is offering right now. */
  activePrompt: ActiveSkipSegment | null;
  // "Undo the last skip" is deliberately absent: the prompt's ✕ dismiss already
  // covers the same need without keeping per-skip state alive.
  /** Track the per-track fields belong to; null = nothing loaded. */
  loadedTrackId: string | null;
  /** The engine has produced real audio for the CURRENT load. Cleared on every
   *  track change; set by the player hook on the engine's `first-audio` event.
   *
   *  WHY it is a separate flag from `isPlaying`: the player store's `isPlaying`
   *  is a projection of `play`/`pause` pushes, which can arrive before a single
   *  byte of THIS load has been decoded (and after a seek ack). `first-audio` is
   *  the engine's own proof that real audio flowed, and it is re-armed per load
   *  — so this flag is the only thing that can distinguish "playing" from
   *  "actually playable". */
  hasRealPlayback: boolean;

  /** Publish the resolution of `trackId` (also marks it as the loaded track). */
  setResolved: (
    trackId: string,
    segments: readonly ActiveSkipSegment[],
    /** Segments the chapters suppressed; defaults to none so every existing
     *  caller keeps working unchanged. */
    chapterSuppressed?: readonly ActiveSkipSegment[],
  ) => void;
  /** Publish the chapters read for `trackId` (late: after `first-audio`). */
  setChapters: (
    trackId: string,
    chapters: readonly ClassifiedChapter[],
  ) => void;
  /** Start a fresh load for `trackId`: clears per-track state, keeps preferences. */
  resetForTrack: (trackId: string) => void;
  /** Forget everything per-track (playback stopped having a track). */
  clear: () => void;
  /** Record that a segment was auto-skipped this load (idempotent, A2). */
  markSkipped: (id: string) => void;
  /** Record that the user dismissed a segment this load (idempotent, C1). */
  suppress: (id: string) => void;
  /** Show/clear the manual-mode prompt. */
  setPrompt: (segment: ActiveSkipSegment | null) => void;
  /** Change one category's action and persist the whole map. */
  setCategoryAction: (category: SkipCategory, action: SkipAction) => void;
  /** Set when the engine reports real audio for this load (`first-audio`). */
  markRealPlayback: () => void;
  /** Read the persisted preferences once per session. */
  hydratePreferences: () => void;
}

/**
 * Set before the read so a re-entrant call (React StrictMode mounts effects
 * twice) cannot start a second hydration.
 */
let preferencesHydrated = false;

function persistActions(actions: SkipCategoryActions, source: string): void {
  safeLocalStorageSet(
    SKIP_ACTIONS_STORAGE_KEY,
    JSON.stringify(actions),
    "skip-actions-write",
    source,
  );
}

/** Canonical order + dedupe, so a stored list and the UI never disagree. */
function orderCategories(categories: readonly SkipCategory[]): SkipCategory[] {
  return SKIP_CATEGORY_ORDER.filter((category) =>
    categories.includes(category),
  );
}

function sameActions(
  left: SkipCategoryActions,
  right: SkipCategoryActions,
): boolean {
  return SKIP_CATEGORY_ORDER.every(
    (category) => left[category] === right[category],
  );
}

/** Read + validate one actions object out of a parsed JSON value. */
function actionsFromValue(
  parsed: unknown,
  issues: string[],
): SkipCategoryActions | null {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    issues.push("actions-shape");
    return null;
  }
  const record = parsed as Record<string, unknown>;

  const actions: Record<SkipCategory, SkipAction> = { ...DEFAULT_ACTIONS };
  let known = 0;
  let dropped = 0;
  for (const [key, value] of Object.entries(record)) {
    // An unknown MEMBER (a category from a newer build) is dropped rather than
    // trusted: reading it as a setting would let a future category silently
    // drive this build's behaviour.
    if (!isSkipCategory(key)) {
      dropped += 1;
      continue;
    }
    // An unknown VALUE for a known category is likewise dropped, and the
    // category keeps its default: half a setting is worse than none.
    if (!isSkipAction(value)) {
      dropped += 1;
      continue;
    }
    actions[key] = value;
    known += 1;
  }

  if (known === 0) {
    // Nothing usable at all: "every category was renamed" is corruption, not a
    // choice the user made.
    issues.push("actions-unknown");
    return null;
  }
  if (dropped > 0) issues.push("actions-dropped");
  return actions;
}

/**
 * Read the stored per-category actions, migrating the legacy pair on first use.
 *
 * The legacy pair could express only four of the six real combinations:
 * - `mode: "auto"`     + category enabled → `auto`
 * - `mode: "manual"`   + category enabled → `ask`
 * - (either mode)      + category disabled → `off`
 *
 * That mapping is total and lossless in the direction that matters: every state
 * an existing user could be in is reproduced exactly. The reverse is not true,
 * which is the point of the change (a user can now auto-skip sponsors while
 * being asked about intros).
 *
 * A successful migration is PERSISTED immediately after hydration, so the
 * conversion happens once rather than on every launch, and so a later build can
 * drop the legacy read entirely.
 */
function readActions(issues: string[]): {
  actions: SkipCategoryActions;
  migrated: boolean;
} {
  const raw = safeLocalStorageGet(
    SKIP_ACTIONS_STORAGE_KEY,
    "skip-actions-read",
    SOURCE,
  );
  if (raw !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      issues.push("actions-parse");
      return { actions: DEFAULT_ACTIONS, migrated: false };
    }
    const actions = actionsFromValue(parsed, issues);
    if (actions === null) return { actions: DEFAULT_ACTIONS, migrated: false };
    return { actions, migrated: false };
  }

  // No new-format value: convert the legacy pair, if the user ever chose one.
  const legacy = readLegacyPreferences(issues);
  if (legacy === null) {
    // Nothing stored at all = a fresh install. Not an issue worth a warning.
    return { actions: DEFAULT_ACTIONS, migrated: false };
  }
  return { actions: legacy, migrated: true };
}

/**
 * Convert `mode` + `enabledCategories` into the per-category map, or null when
 * neither key holds anything usable.
 *
 * Validation mirrors the old readers verbatim (unknown members dropped, corrupt
 * JSON → all-on, `[]` preserved as "everything off") because those rules were
 * the old contract and a migration that re-interpreted them would change a
 * choice the user made.
 */
function readLegacyPreferences(issues: string[]): SkipCategoryActions | null {
  const rawMode = safeLocalStorageGet(
    SKIP_MODE_STORAGE_KEY,
    "skip-mode-read",
    SOURCE,
  );
  const rawCategories = safeLocalStorageGet(
    SKIP_CATEGORIES_STORAGE_KEY,
    "skip-categories-read",
    SOURCE,
  );
  if (rawMode === null && rawCategories === null) return null;

  let mode: "auto" | "manual" = "auto";
  if (rawMode !== null) {
    if (rawMode === "auto" || rawMode === "manual") {
      mode = rawMode;
    } else {
      issues.push("mode-invalid");
    }
  }

  const enabled = legacyEnabledCategories(rawCategories, issues);
  const perCategory: SkipAction = mode === "auto" ? "auto" : "ask";

  const actions: Record<SkipCategory, SkipAction> = { ...DEFAULT_ACTIONS };
  for (const category of SKIP_CATEGORY_ORDER) {
    actions[category] = enabled.includes(category) ? perCategory : "off";
  }
  return actions;
}

function legacyEnabledCategories(
  raw: string | null,
  issues: string[],
): readonly SkipCategory[] {
  if (raw === null) return SKIP_CATEGORIES;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    issues.push("categories-parse");
    return SKIP_CATEGORIES;
  }
  if (!Array.isArray(parsed)) {
    issues.push("categories-shape");
    return SKIP_CATEGORIES;
  }
  if (parsed.length === 0) return [];
  const known = orderCategories(parsed.filter(isSkipCategory));
  if (known.length === 0) {
    issues.push("categories-unknown");
    return SKIP_CATEGORIES;
  }
  if (known.length !== parsed.length) issues.push("categories-dropped");
  return known;
}

export const useSkipSegmentsStore = create<SkipSegmentsState>((set, get) => ({
  segments: [],
  chapters: [],
  chapterSuppressedSegments: [],
  categoryActions: { ...DEFAULT_ACTIONS },
  skippedIds: [],
  suppressedIds: [],
  activePrompt: null,
  loadedTrackId: null,
  hasRealPlayback: false,

  setResolved: (trackId, segments, chapterSuppressed) => {
    // Copy: the caller's array may be reused/mutated by a resolver cache, and a
    // subscriber must never observe it change underneath the last snapshot.
    // Deliberately does NOT touch `hasRealPlayback`: resolving segments is a
    // library read, not evidence that this load has played a single byte.
    set({
      loadedTrackId: trackId,
      segments: [...segments],
      chapterSuppressedSegments: [...(chapterSuppressed ?? [])],
    });
  },

  setChapters: (trackId, chapters) => {
    // Stale guard: the chapters read is async and fires after `first-audio`, so
    // it can land after the user skipped to the next track. Publishing it then
    // would paint the previous episode's bands on the new one.
    if (get().loadedTrackId !== trackId) return;
    set({ chapters: [...chapters] });
  },

  resetForTrack: (trackId) => {
    set({
      loadedTrackId: trackId,
      segments: [],
      chapters: [],
      chapterSuppressedSegments: [],
      skippedIds: [],
      suppressedIds: [],
      activePrompt: null,
      // A new load has produced no audio yet; the engine re-arms its own
      // `first-audio` per load for the same reason.
      hasRealPlayback: false,
    });
  },

  clear: () => {
    set({
      loadedTrackId: null,
      segments: [],
      chapters: [],
      chapterSuppressedSegments: [],
      skippedIds: [],
      suppressedIds: [],
      activePrompt: null,
      hasRealPlayback: false,
    });
  },

  markSkipped: (id) => {
    set((state) => {
      if (state.skippedIds.includes(id)) return state;
      return { skippedIds: [...state.skippedIds, id] };
    });
  },

  suppress: (id) => {
    set((state) => {
      if (state.suppressedIds.includes(id)) return state;
      return { suppressedIds: [...state.suppressedIds, id] };
    });
  },

  setPrompt: (segment) => {
    set((state) => {
      const current = state.activePrompt;
      if (segment === null) {
        // The tick runs ~5/s: an unchanged "no prompt" must not create a new
        // state object, or every subscriber re-renders while nothing happens.
        return current === null ? state : { activePrompt: null };
      }
      if (
        current !== null &&
        current.id === segment.id &&
        current.start === segment.start &&
        current.end === segment.end &&
        current.category === segment.category &&
        current.label === segment.label &&
        current.source === segment.source
      ) {
        return state;
      }
      return { activePrompt: segment };
    });
  },

  setCategoryAction: (category, action) => {
    const { categoryActions } = get();
    if (categoryActions[category] === action) return;
    const next: SkipCategoryActions = {
      ...categoryActions,
      [category]: action,
    };
    persistActions(next, SOURCE);
    set({ categoryActions: next });
  },

  markRealPlayback: () => {
    // Hot path: `first-audio` is emitted once per load, but a guard keeps a
    // duplicate push (or a StrictMode double-mount race) from writing a new
    // state object and re-rendering every rail for nothing.
    if (get().hasRealPlayback) return;
    set({ hasRealPlayback: true });
  },

  hydratePreferences: () => {
    if (preferencesHydrated) return;
    preferencesHydrated = true;

    const issues: string[] = [];
    const { actions, migrated } = readActions(issues);

    // ONE warn for the whole read: a corrupt key is one event, not one per
    // field, and the message names reasons only (never the stored payload).
    if (issues.length > 0) {
      void captureError({
        level: "warn",
        source: SOURCE,
        message: `preferences-invalid: ${issues.join(",")}`,
      });
    }

    // Write the migrated map back so the conversion is a ONE-TIME event: the
    // legacy keys stay untouched (a downgrade still finds them), but this build
    // never re-reads them.
    if (migrated) persistActions(actions, SOURCE);

    const state = get();
    if (sameActions(state.categoryActions, actions)) return;
    set({ categoryActions: { ...actions } });
  },
}));

/** Test-only reset: shipped defaults, preferences armed for a fresh read. */
export function __resetSkipSegmentsStoreForTest(): void {
  preferencesHydrated = false;
  useSkipSegmentsStore.setState({
    segments: [],
    chapters: [],
    chapterSuppressedSegments: [],
    categoryActions: { ...DEFAULT_ACTIONS },
    skippedIds: [],
    suppressedIds: [],
    activePrompt: null,
    loadedTrackId: null,
    hasRealPlayback: false,
  });
}
