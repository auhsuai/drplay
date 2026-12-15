// Shared keyboard guards for list multi-select "select all" (Ctrl/Cmd+A).
// Pure on purpose: no React, no storage, no DOM mutation and no event
// side effects — callers own preventDefault/stopPropagation once their own
// surface and overlay guards allow the shortcut through.

const SELECT_ALL_KEY = "a";

/**
 * Input types that do NOT accept typed text, so Ctrl+A is not the browser's
 * text-select-all there and must stay available to list selection (a focused
 * checkbox is the common case). Every other input type — including no type,
 * which browsers treat as text, and unknown types, which also fall back to
 * text — counts as a text entry.
 */
const NON_TEXT_INPUT_TYPES: ReadonlySet<string> = new Set([
  "checkbox",
  "radio",
  "button",
  "submit",
  "reset",
  "file",
  "image",
  "range",
  "color",
  "hidden",
]);

/** `contenteditable` attribute values that make an element an editable host. */
const EDITABLE_CONTENT_VALUES: ReadonlySet<string> = new Set([
  "true",
  "plaintext-only",
]);

/**
 * True when `target` is a field where Ctrl+A means the browser's
 * "select all text" — textarea, contenteditable, or a text-entry input.
 * Non-text inputs (checkbox, radio, button, file, range, color, hidden, …)
 * return false so the list select-all shortcut still works while one is
 * focused.
 */
export function isTextEntryTarget(target: Element | null): boolean {
  if (target === null) return false;

  const tagName = target.tagName.toUpperCase();
  if (tagName === "TEXTAREA") return true;

  if (tagName === "INPUT") {
    const input = target as HTMLInputElement;
    const type = input.type.toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(type);
  }

  if (target instanceof HTMLElement && target.isContentEditable) return true;

  // Attribute fallback for engines where `isContentEditable` is not
  // implemented (jsdom) and for the explicit plaintext-only mode.
  const contentEditable = target.getAttribute("contenteditable");
  return (
    contentEditable !== null &&
    EDITABLE_CONTENT_VALUES.has(contentEditable.trim().toLowerCase())
  );
}

/**
 * True for Ctrl+A and Cmd/Meta+A with no other modifier and no IME
 * composition. Accepts both "a" and "A" because CapsLock / Shift-modifier
 * reporting can upper-case the key. Never preventDefaults the event.
 */
export function isSelectAllShortcut(event: KeyboardEvent): boolean {
  const commandModifier = event.ctrlKey || event.metaKey;
  return (
    commandModifier &&
    !event.altKey &&
    !event.shiftKey &&
    !event.isComposing &&
    event.key.toLowerCase() === SELECT_ALL_KEY
  );
}
