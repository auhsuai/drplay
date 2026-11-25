/**
 * Pure data layer for keyboard bindings.
 *
 * A `KeyBinding` is the COMPARABLE form of a chord ("n" + ctrl), not a display
 * string and not a predicate: the existing `PlayerCommand.match` closures keep
 * working untouched, and later phases can both rebind a command and render its
 * label from one source of truth without the two drifting apart.
 *
 * No I/O, no storage, no logging — every function here is a pure transform of
 * its arguments, so the registry layer above can stay trivially testable.
 */

export interface KeyBinding {
  /**
   * Canonical `KeyboardEvent.key` token — see `normalizeKey`. Single letters
   * and digits stay as typed in lower/upper form respectively, arrows keep
   * their browser spelling ("ArrowRight"), and the space bar becomes "Space".
   */
  key: string;
  ctrl?: boolean | undefined;
  shift?: boolean | undefined;
  alt?: boolean | undefined;
}

/**
 * Combination ceiling: at most two modifiers plus the main key. Three
 * modifiers would be a four-key chord, which users cannot reliably type and
 * which collides with OS/WebView accelerator families.
 */
export const MAX_BINDING_KEYS = 3;

/** Modifier fields on `KeyBinding`, in struct order (display order differs). */
export const MODIFIER_KEYS = ["ctrl", "shift", "alt"] as const;
export type ModifierName = (typeof MODIFIER_KEYS)[number];

/**
 * Keys whose `KeyboardEvent.key` is a WORD rather than a character. They are
 * the only keys where "the character as typed" is not already canonical, so
 * `normalizeKey` has to map their alternative spellings onto one form.
 */
export const NAMED_KEYS: readonly string[] = [
  "Space",
  "Enter",
  "Escape",
  "Tab",
  "Backspace",
  "Delete",
  "Insert",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  ...Array.from({ length: 24 }, (_unused, index) => `F${String(index + 1)}`),
];

/**
 * `event.key` values that denote a MODIFIER itself. Pressing one of these alone
 * is not a chord: it is the user reaching for a modifier, so it must never
 * become a binding.
 */
const BARE_MODIFIER_KEYS: ReadonlySet<string> = new Set([
  "Control",
  "Shift",
  "Alt",
  "Meta",
  "OS",
  "AltGraph",
  "CapsLock",
  "Fn",
  "FnLock",
  "Hyper",
  "Super",
  "Symbol",
  "SymbolLock",
]);

/**
 * Lower-cased spellings that all mean the same named key. Covers the browser's
 * canonical names, the legacy aliases older engines emit, and hand-written data
 * (S2 default binding tables, a persisted user override) where casing is slack.
 */
const NAMED_KEY_ALIASES: ReadonlyMap<string, string> = new Map([
  ["space", "Space"],
  // A raw " " is invisible in a label and silently lost by JSON/trim paths, so
  // the canonical token is the word.
  ["spacebar", "Space"],
  ["esc", "Escape"],
  ["return", "Enter"],
  ["del", "Delete"],
  ["ins", "Insert"],
  ["up", "ArrowUp"],
  ["down", "ArrowDown"],
  ["left", "ArrowLeft"],
  ["right", "ArrowRight"],
  ["pageup", "PageUp"],
  ["pagedown", "PageDown"],
  // The canonical spellings map to themselves, which makes normalizeKey
  // idempotent and lets both sides of a comparison be normalised safely.
  ...NAMED_KEYS.map((key): [string, string] => [key.toLowerCase(), key]),
]);

/** `/^f?1..24$/i` shape check for function keys, which alias by number only. */
const FUNCTION_KEY_PATTERN = /^f([1-9]|1[0-9]|2[0-4])$/i;
const LETTER_PATTERN = /^[a-zA-Z]$/;

/**
 * Modifier display order is Ctrl, Alt, Shift — the convention the existing
 * labels already use ("Ctrl+Alt+Left", "Ctrl+Shift+S"). It deliberately differs
 * from `MODIFIER_KEYS`, which follows the struct field order.
 */
const MODIFIER_DISPLAY_ORDER: readonly ModifierName[] = [
  "ctrl",
  "alt",
  "shift",
];
const MODIFIER_LABELS: Readonly<Record<ModifierName, string>> = {
  ctrl: "Ctrl",
  alt: "Alt",
  shift: "Shift",
};

/**
 * Display spellings that differ from the canonical token. Anything absent falls
 * back to the token itself, so "Enter"/"Tab"/"Backspace"/"F8"/punctuation need
 * no entry — only the ones a UI must shorten or pictograph.
 */
const KEY_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  Space: "Space",
  Escape: "Esc",
  ArrowUp: "\u2191",
  ArrowDown: "\u2193",
  ArrowLeft: "\u2190",
  ArrowRight: "\u2192",
};

/**
 * Canonical, comparable form of a key.
 *
 * Rules: single letters are lower-cased (CapsLock/Shift report the upper-case
 * form of the same physical key), the space bar becomes "Space", named keys get
 * one spelling, and everything else — digits, punctuation — is kept exactly as
 * typed because "=" and "+" are genuinely different physical keys.
 *
 * Never throws: an unrecognised key falls back to the raw string so a future
 * browser key cannot crash the settings screen.
 */
export function normalizeKey(rawKey: string): string {
  if (rawKey === " ") return "Space";

  const named = NAMED_KEY_ALIASES.get(rawKey.toLowerCase());
  if (named !== undefined) return named;

  const functionKey = FUNCTION_KEY_PATTERN.exec(rawKey);
  if (functionKey !== null) {
    const digits = functionKey[1];
    if (digits !== undefined) return `F${digits}`;
  }

  if (LETTER_PATTERN.test(rawKey)) return rawKey.toLowerCase();

  return rawKey;
}

/**
 * Build a binding from a keydown, or `null` when the event cannot BE a binding:
 * a bare modifier press, or any Meta/OS-super chord (the OS swallows those, and
 * the app deliberately leaves them unbound).
 *
 * Modifiers use `|| undefined` rather than `false` so an absent modifier is
 * absent: under `exactOptionalPropertyTypes` that keeps two equivalent bindings
 * structurally equal.
 */
export function bindingFromEvent(event: KeyboardEvent): KeyBinding | null {
  if (event.metaKey) return null;
  if (BARE_MODIFIER_KEYS.has(event.key)) return null;
  return {
    key: normalizeKey(event.key),
    ctrl: event.ctrlKey || undefined,
    shift: event.shiftKey || undefined,
    alt: event.altKey || undefined,
  };
}

/** True when the event has exactly the binding's key and modifiers. */
export function matchesBinding(
  event: KeyboardEvent,
  binding: KeyBinding,
): boolean {
  // Checked first and unconditionally: a Meta chord is never ours, whatever
  // the binding asks for.
  if (event.metaKey) return false;
  const ctrlHeld = binding.ctrl === true;
  const shiftHeld = binding.shift === true;
  const altHeld = binding.alt === true;
  return (
    event.ctrlKey === ctrlHeld &&
    event.shiftKey === shiftHeld &&
    event.altKey === altHeld &&
    normalizeKey(event.key) === normalizeKey(binding.key)
  );
}

/** Total key count of a binding: every active modifier plus the main key. */
export function bindingKeyCount(binding: KeyBinding): number {
  let count = 1;
  for (const modifier of MODIFIER_KEYS) {
    if (binding[modifier] === true) count += 1;
  }
  return count;
}

function displayKey(key: string): string {
  const canonical = normalizeKey(key);
  const named = KEY_DISPLAY_NAMES[canonical];
  if (named !== undefined) return named;
  // Letters and digits read better upper-case ("n" -> "N", "0" -> "0");
  // punctuation has no case and is already the glyph the user pressed.
  if (canonical.length === 1 && /[a-z0-9]/.test(canonical)) {
    return canonical.toUpperCase();
  }
  return canonical;
}

/** Human-readable label for one binding: "Ctrl+Shift+S", "Space", "\u2191". */
export function formatBinding(binding: KeyBinding): string {
  const parts: string[] = [];
  for (const modifier of MODIFIER_DISPLAY_ORDER) {
    if (binding[modifier] === true) parts.push(MODIFIER_LABELS[modifier]);
  }
  const key = displayKey(binding.key);
  // A key-less binding must not render a dangling "Ctrl+".
  if (key !== "") parts.push(key);
  return parts.join("+");
}

/**
 * Labels for several slots joined with " / " — the shape the volume command
 * already shows ("\u2191 / Ctrl+\u2191"). An unbound command renders as "" so the
 * existing `shortcut: ""` placeholder stays representable.
 */
export function formatBindings(bindings: readonly KeyBinding[]): string {
  return bindings.map(formatBinding).join(" / ");
}

/**
 * Structural equality. Modifier order is irrelevant because the fields are
 * named. `undefined` and `false` both mean "not held" and compare equal, so a
 * binding that survived a JSON round-trip still matches a freshly built one.
 */
export function sameBinding(a: KeyBinding, b: KeyBinding): boolean {
  return (
    normalizeKey(a.key) === normalizeKey(b.key) &&
    (a.ctrl === true) === (b.ctrl === true) &&
    (a.shift === true) === (b.shift === true) &&
    (a.alt === true) === (b.alt === true)
  );
}

/**
 * True when the binding is a legal user choice: within the three-key ceiling,
 * not empty, and not a bare modifier.
 *
 * "No Meta" needs no check here: `KeyBinding` has no `meta` field at all, so a
 * Meta chord cannot be represented — the constraint is structural.
 *
 * Reserved chords are a separate concern (see `reserved.ts`): a binding can be
 * well-shaped and still be claimed by another surface.
 */
export function isBindingShapeValid(binding: KeyBinding): boolean {
  if (bindingKeyCount(binding) > MAX_BINDING_KEYS) return false;
  const key = normalizeKey(binding.key);
  if (key === "") return false;
  return !BARE_MODIFIER_KEYS.has(key);
}
