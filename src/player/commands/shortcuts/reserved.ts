/**
 * Chords that are already owned by a surface which does NOT go through the
 * player command registry. Binding a command onto one of them would break that
 * surface, so the settings screen must reject the choice.
 *
 * These are NOT commands: there is no command id, no label row, and no
 * shortcut table entry for any of them. Their only observable effect is a
 * rejection toast when the user tries to bind one — and in a production build
 * the dev-only entries do not exist at all, so that rejection does not happen
 * either.
 *
 * The dev/prod split is a COMPILE-TIME gate (below), not a runtime filter: Vite
 * replaces `import.meta.env.DEV` with `false` in a production bundle, so the
 * whole dev-only array — reasonKeys included — is dead-code eliminated.
 */
import { sameBinding, type KeyBinding } from "./binding";

export type ReservedReason =
  | "app-reload"
  | "devtools"
  | "view-source"
  | "overlay-close"
  | "focus-traversal"
  | "search-focus"
  | "search-scope"
  | "navigate-back"
  | "select-all"
  | "debug-panel";

export interface ReservedChord {
  binding: KeyBinding;
  reason: ReservedReason;
  /** i18n key for the rejection toast — labels live in the locale files. */
  reasonKey: string;
  /**
   * Reserved only outside production (dev tooling that does not exist in a
   * packaged build). Kept as documentation of intent and as the marker that
   * separates the two groups below; the shipped list is already correct for the
   * current environment, so nothing filters on it at runtime.
   */
  devOnly?: boolean | undefined;
}

function reasonKeyFor(reason: ReservedReason): string {
  // One convention, so a reason can never be added without its toast string.
  return `shortcuts.reserved.${reason.replace(/-/g, "_")}`;
}

interface ReservedChordSeed {
  binding: KeyBinding;
  reason: ReservedReason;
}

function toChord(seed: ReservedChordSeed, devOnly: boolean): ReservedChord {
  return {
    binding: seed.binding,
    reason: seed.reason,
    reasonKey: reasonKeyFor(seed.reason),
    devOnly: devOnly || undefined,
  };
}

/**
 * Owned by code that runs in EVERY build. Evidence:
 * - Escape: `useNowPlayingShortcuts.ts` peel layer (fullscreen -> overlay ->
 *   close) plus ~15 modals; backed by `useMainContentKeyboard.ts:108/119`.
 * - Tab: WebView focus traversal — the browser moves focus before any handler.
 * - F5 (no modifiers): `src-tauri/src/webview_keys/classifier.rs:43` ->
 *   `Chord::Reload`, the app's own ordered reload flow. Shift/Ctrl variants are
 *   deliberately passthrough there (asserted in the same file's tests), so only
 *   the plain chord is claimed.
 * - Ctrl+F: `useMainContentKeyboard.ts:66` and `HomeTab.tsx:69` focus search.
 * - Ctrl+D: `useMainContentKeyboard.ts:84-88` flips the search scope.
 * - Backspace (no modifiers): `useMainContentKeyboard.ts:133` and
 *   `HomeTab.tsx:76` navigate back one folder.
 * - Ctrl+A: list multi-select "select all" (`src/utils/selectionShortcuts.ts`),
 *   owned by the list surfaces (My Drive/search, Playlist, Queue, Trash) rather
 *   than the player registry. Reserved so a player command cannot bind it and
 *   double-fire alongside the surfaces.
 */
const ALWAYS_RESERVED_SEEDS: readonly ReservedChordSeed[] = [
  { binding: { key: "Escape" }, reason: "overlay-close" },
  { binding: { key: "Tab" }, reason: "focus-traversal" },
  { binding: { key: "F5" }, reason: "app-reload" },
  { binding: { key: "f", ctrl: true }, reason: "search-focus" },
  { binding: { key: "d", ctrl: true }, reason: "search-scope" },
  { binding: { key: "Backspace" }, reason: "navigate-back" },
  { binding: { key: "a", ctrl: true }, reason: "select-all" },
];

/**
 * Dev-tooling chords. Evidence:
 * - F12 / Ctrl+Shift+I / Ctrl+Shift+J: `classifier.rs:47-52` -> `Chord::DevTools`.
 * - Ctrl+U: `classifier.rs:56` -> `Chord::ViewSource`.
 * - Ctrl+Shift+D: DEV-only debug panel, called out at
 *   `useMainContentKeyboard.ts:82-83` as the reason Ctrl+D excludes Shift.
 *
 * In a packaged build `AreBrowserAcceleratorKeysEnabled(false)` turns the
 * browser accelerators off and the Rust layer never classifies these, so the
 * chords are dead there and safe to bind. Hence: reserved in dev only.
 */
const DEV_RESERVED_SEEDS: readonly ReservedChordSeed[] = [
  { binding: { key: "F12" }, reason: "devtools" },
  { binding: { key: "i", ctrl: true, shift: true }, reason: "devtools" },
  { binding: { key: "j", ctrl: true, shift: true }, reason: "devtools" },
  { binding: { key: "u", ctrl: true }, reason: "view-source" },
  { binding: { key: "d", ctrl: true, shift: true }, reason: "debug-panel" },
];

/**
 * The always-reserved set, built once from the seeds above. Module-private: the
 * only public value is `RESERVED_CHORDS`, already gated for this environment.
 */
const ALWAYS_RESERVED_CHORDS: readonly ReservedChord[] =
  ALWAYS_RESERVED_SEEDS.map((seed) => toChord(seed, false));

/** The dev-tooling set, marked `devOnly: true`. */
const DEV_RESERVED_CHORDS: readonly ReservedChord[] = DEV_RESERVED_SEEDS.map(
  (seed) => toChord(seed, true),
);

/**
 * The reserved set for THIS build. `import.meta.env.DEV` is replaced by a
 * literal at build time and the ternary folds, so a production bundle keeps only
 * `ALWAYS_RESERVED_CHORDS` and the dev-only entries — reasonKeys included — are
 * dead-code eliminated instead of being filtered at runtime.
 */
export const RESERVED_CHORDS: readonly ReservedChord[] = import.meta.env.DEV
  ? [...ALWAYS_RESERVED_CHORDS, ...DEV_RESERVED_CHORDS]
  : ALWAYS_RESERVED_CHORDS;

/**
 * The reserved chord this binding collides with, or `null` when it is free.
 *
 * Scans the already-gated list in declaration order (always entries first), so
 * the reported reason is deterministic. `isDev` is deliberately NOT a parameter:
 * `RESERVED_CHORDS` is already correct for the running environment, and a
 * runtime flag here would imply a second, divergent gate.
 */
export function findReservedChord(binding: KeyBinding): ReservedChord | null {
  for (const chord of RESERVED_CHORDS) {
    if (sameBinding(chord.binding, binding)) return chord;
  }
  return null;
}
