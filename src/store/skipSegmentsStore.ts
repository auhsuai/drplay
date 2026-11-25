/**
 * Player-side state for the "skip segments" feature.
 *
 * TWO lifetimes share this store, and conflating them is what the split
 * prevents:
 * - PER-TRACK, reset on every load: the resolved segments, which ones already
 *   fired (A2) or were dismissed (C1), and the manual-mode prompt.
 *   `resetForTrack` clears exactly these.
 * - GLOBAL PREFERENCES, kept forever: auto/manual mode and the category
 *   allowlist. They are NOT account-scoped on purpose. They describe how this
 *   installation should react to segments, exactly like the tray preference
 *   (`appUiState.LS_MINIMIZE_TO_TRAY`), not what data belongs to an account —
 *   the segments themselves are already per-account in Dexie. Wiping them on
 *   logout would silently re-enable auto-skip for the next user of the machine,
 *   which is the behaviour a preference must never have.
 *
 * The store holds no clock, no I/O and no player handle: the hook decides WHEN
 * to change it, this module only records the decision. That keeps the
 * `timeupdate` path (~5/s) from touching storage and keeps the whole state
 * machine testable without jsdom timers.
 */

import { create } from "zustand";
import { captureError } from "../utils/errorLog";
import { safeLocalStorageGet, safeLocalStorageSet } from "../utils/storageKeys";
import { SKIP_CATEGORY_ORDER, SKIP_MODES } from "../utils/skipSegments/types";
import type {
  ActiveSkipSegment,
  SkipCategory,
  SkipMode,
} from "../utils/skipSegments/types";

const SOURCE = "skipSegments/store";

export const SKIP_MODE_STORAGE_KEY = "drplay_skip_mode_v1";
export const SKIP_CATEGORIES_STORAGE_KEY = "drplay_skip_categories_v1";

/** Auto mode is the feature's reason to exist; manual is the opt-in. */
const DEFAULT_MODE: SkipMode = "auto";

/** Every category starts switched on: a new segment is active when drawn. */
const DEFAULT_ENABLED_CATEGORIES: readonly SkipCategory[] = SKIP_CATEGORY_ORDER;

/**
 * Set form of the category union, so a stored string can be narrowed without
 * asking `SKIP_CATEGORIES.includes` to prove the answer it is asked for.
 */
const SKIP_CATEGORY_SET: ReadonlySet<string> = new Set(SKIP_CATEGORY_ORDER);

function isSkipCategory(value: unknown): value is SkipCategory {
  return typeof value === "string" && SKIP_CATEGORY_SET.has(value);
}

function isSkipMode(value: unknown): value is SkipMode {
  return (
    typeof value === "string" &&
    (SKIP_MODES as readonly string[]).includes(value)
  );
}

interface SkipSegmentsState {
  /** Segments resolved for the CURRENT track (already clamped to duration). */
  segments: ActiveSkipSegment[];
  /** How the player reacts to a segment: jump automatically, or only prompt. */
  mode: SkipMode;
  /** Categories allowed to skip. */
  enabledCategories: SkipCategory[];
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
  /** Change auto/manual and persist it. */
  setMode: (mode: SkipMode) => void;
  /** Enable/disable one category and persist the allowlist. */
  setCategoryEnabled: (category: SkipCategory, enabled: boolean) => void;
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

function persistMode(mode: SkipMode, source: string): void {
  safeLocalStorageSet(SKIP_MODE_STORAGE_KEY, mode, "skip-mode-write", source);
}

function persistCategories(
  categories: readonly SkipCategory[],
  source: string,
): void {
  safeLocalStorageSet(
    SKIP_CATEGORIES_STORAGE_KEY,
    JSON.stringify(categories),
    "skip-categories-write",
    source,
  );
}

/** Canonical order + dedupe, so the stored list and the UI never disagree. */
function orderCategories(categories: readonly SkipCategory[]): SkipCategory[] {
  return SKIP_CATEGORY_ORDER.filter((category) =>
    categories.includes(category),
  );
}

function readMode(issues: string[]): SkipMode {
  const raw = safeLocalStorageGet(
    SKIP_MODE_STORAGE_KEY,
    "skip-mode-read",
    SOURCE,
  );
  if (raw === null) return DEFAULT_MODE;
  if (isSkipMode(raw)) return raw;
  issues.push("mode-invalid");
  return DEFAULT_MODE;
}

/**
 * Read the allowlist.
 *
 * Every unknown member is DROPPED rather than trusted (a value from a newer
 * build must not silently act as an enabled category), and a list that ends up
 * empty while the stored list was not empty falls back to all-on: "all categories
 * were renamed" is corruption, while `[]` is the user switching everything off.
 * That empty-but-valid case is preserved verbatim — it is a real choice.
 */
function readCategories(issues: string[]): readonly SkipCategory[] {
  const raw = safeLocalStorageGet(
    SKIP_CATEGORIES_STORAGE_KEY,
    "skip-categories-read",
    SOURCE,
  );
  if (raw === null) return DEFAULT_ENABLED_CATEGORIES;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    issues.push("categories-parse");
    return DEFAULT_ENABLED_CATEGORIES;
  }

  if (!Array.isArray(parsed)) {
    issues.push("categories-shape");
    return DEFAULT_ENABLED_CATEGORIES;
  }
  if (parsed.length === 0) return [];

  const known = orderCategories(parsed.filter(isSkipCategory));
  if (known.length === 0) {
    issues.push("categories-unknown");
    return DEFAULT_ENABLED_CATEGORIES;
  }
  if (known.length !== parsed.length) issues.push("categories-dropped");
  return known;
}

function sameCategories(
  left: readonly SkipCategory[],
  right: readonly SkipCategory[],
): boolean {
  return (
    left.length === right.length &&
    left.every((category, index) => right[index] === category)
  );
}

export const useSkipSegmentsStore = create<SkipSegmentsState>((set, get) => ({
  segments: [],
  mode: DEFAULT_MODE,
  enabledCategories: [...DEFAULT_ENABLED_CATEGORIES],
  skippedIds: [],
  suppressedIds: [],
  activePrompt: null,
  loadedTrackId: null,
  hasRealPlayback: false,

  setResolved: (trackId, segments) => {
    // Copy: the caller's array may be reused/mutated by a resolver cache, and a
    // subscriber must never observe it change underneath the last snapshot.
    // Deliberately does NOT touch `hasRealPlayback`: resolving segments is a
    // library read, not evidence that this load has played a single byte.
    set({ loadedTrackId: trackId, segments: [...segments] });
  },

  resetForTrack: (trackId) => {
    set({
      loadedTrackId: trackId,
      segments: [],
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

  setMode: (mode) => {
    if (get().mode === mode) return;
    persistMode(mode, SOURCE);
    set({ mode });
  },

  setCategoryEnabled: (category, enabled) => {
    const { enabledCategories } = get();
    if (enabledCategories.includes(category) === enabled) return;
    const next = SKIP_CATEGORY_ORDER.filter((item) =>
      item === category ? enabled : enabledCategories.includes(item),
    );
    persistCategories(next, SOURCE);
    set({ enabledCategories: next });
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
    const mode = readMode(issues);
    const enabledCategories = readCategories(issues);

    // ONE warn for the whole read: a corrupt key is one event, not one per
    // field, and the message names reasons only (never the stored payload).
    if (issues.length > 0) {
      void captureError({
        level: "warn",
        source: SOURCE,
        message: `preferences-invalid: ${issues.join(",")}`,
      });
    }

    const state = get();
    if (
      state.mode === mode &&
      sameCategories(state.enabledCategories, enabledCategories)
    ) {
      return;
    }
    set({ mode, enabledCategories: [...enabledCategories] });
  },
}));

/** Test-only reset: shipped defaults, preferences armed for a fresh read. */
export function __resetSkipSegmentsStoreForTest(): void {
  preferencesHydrated = false;
  useSkipSegmentsStore.setState({
    segments: [],
    mode: DEFAULT_MODE,
    enabledCategories: [...DEFAULT_ENABLED_CATEGORIES],
    skippedIds: [],
    suppressedIds: [],
    activePrompt: null,
    loadedTrackId: null,
    hasRealPlayback: false,
  });
}
