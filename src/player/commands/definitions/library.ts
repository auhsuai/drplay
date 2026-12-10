import { requestLibraryCommand } from "../../../utils/libraryCommands";
import { PLAYER_COMMAND_IDS, type PlayerCommand } from "../ids";

/**
 * Library-surface chords: the listing that My Drive / Recent render, not the
 * player. They live in this registry like every other chord so Settings →
 * Keyboard shortcuts can list and rebind them, but their `run` cannot act
 * directly: the page count, the selection mode and any stacked modal belong to
 * the mounted list, and this module has no access to that state.
 *
 * So `run` only PUBLISHES the intent (`requestLibraryCommand`); `MainContent`
 * subscribes once and applies the same predicate the toolbar button and the
 * pagination buttons already use. Publishing to zero listeners is therefore a
 * normal, safe no-op — Home / Liked / Settings have no list to act on, and the
 * command simply does nothing there.
 *
 * `runPlayerCommand` calls `ctx.onActivity?.()` for EVERY command, so these
 * three also register as "player activity" (revealing the fullscreen chrome).
 * Accepted as-is: the only side effect is chrome visibility, and notifying at
 * that one shared seam is what keeps the keyboard path identical to the menu
 * path. If it ever reads as noise, split the seam — never special-case a
 * command inside `runPlayerCommand`.
 *
 * Not `repeatable`: holding the chord must not flip through pages (the registry
 * drops `event.repeat` before `run`).
 */
export const LIBRARY_COMMANDS: readonly PlayerCommand[] = [
  {
    id: PLAYER_COMMAND_IDS.LIBRARY_NEW_FOLDER,
    labelKey: "player.command.new_folder",
    shortcut: "Ctrl+Shift+N",
    // Mandatory: the browser reads this chord as "new private window", and the
    // app must swallow it even where no folder can be created (virtual root,
    // selection mode, no account) — exactly like Ctrl+D swallows its dialog.
    preventDefault: true,
    defaultBindings: [{ key: "n", ctrl: true, shift: true }],
    // `key.toLowerCase()`: Shift (or CapsLock) makes the browser report "N" for
    // the same physical key. Alt is excluded so OS chords stay untouched.
    match: (e) =>
      (e.ctrlKey || e.metaKey) &&
      e.shiftKey &&
      !e.altKey &&
      e.key.toLowerCase() === "n",
    run: () => {
      requestLibraryCommand("newFolder");
    },
  },
  {
    id: PLAYER_COMMAND_IDS.LIBRARY_PAGE_PREV,
    labelKey: "player.command.page_prev",
    shortcut: "Ctrl+\u2190",
    // Ctrl+Arrow moves the caret word-wise in a text field; the registry's
    // editable-focus guard already stands down there, and this prevents the
    // webview from running its own horizontal scroll on the page.
    preventDefault: true,
    defaultBindings: [{ key: "ArrowLeft", ctrl: true }],
    match: (e) =>
      (e.ctrlKey || e.metaKey) &&
      !e.shiftKey &&
      !e.altKey &&
      e.key === "ArrowLeft",
    run: () => {
      requestLibraryCommand("pagePrev");
    },
  },
  {
    id: PLAYER_COMMAND_IDS.LIBRARY_PAGE_NEXT,
    labelKey: "player.command.page_next",
    shortcut: "Ctrl+\u2192",
    preventDefault: true,
    defaultBindings: [{ key: "ArrowRight", ctrl: true }],
    // Same guards as PAGE_PREV, and Shift is required to be ABSENT: Shift+Arrow
    // is the player's fine seek, which must never be shadowed here.
    match: (e) =>
      (e.ctrlKey || e.metaKey) &&
      !e.shiftKey &&
      !e.altKey &&
      e.key === "ArrowRight",
    run: () => {
      requestLibraryCommand("pageNext");
    },
  },
];
