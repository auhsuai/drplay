import { skipPromptNow } from "../../../hooks/player/usePlayerSkipSegments";
import { useSkipSegmentsStore } from "../../../store/skipSegmentsStore";
import { PLAYER_COMMAND_IDS, type PlayerCommand } from "../ids";
import {
  isKeyboardCardNavigationEnabled,
  isTextEditableTarget,
} from "../../../utils/keyboardCardNavigationSetting";
import { noModifiers } from "./helpers";

/**
 * Elements that already own `Enter` for their own purpose.
 *
 * WHY this list and not `isEditableFocus`: the registry's guard only knows
 * INPUT/TEXTAREA/contentEditable, but this app binds `Enter` on its own focused
 * rows and cards — `SongCard`, `QueueList`, `VirtualizedSongList`, `TrackInfo`,
 * `PaginationControls` and `NavItem` all activate on Enter. Without this gate a
 * single Enter on a focused song row would both open the row AND move the
 * playhead. The registry is deliberately NOT changed: this is one command's
 * collision, not a global policy.
 *
 * The selectors are the ARIA roles that behave like a button, plus the native
 * controls. `[contenteditable="true"]` repeats the registry's check because this
 * gate is also consulted on the OVERRIDE path, where the registry's own
 * `match` guard is bypassed.
 */
const INTERACTIVE_SELECTOR = [
  "button",
  "a",
  "input",
  "textarea",
  "select",
  '[role="button"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="option"]',
  '[role="tab"]',
  '[contenteditable="true"]',
].join(", ");

/**
 * True when the focused element activates on Enter itself.
 *
 * `body`/`documentElement` mean "nothing is focused" — that is the player's own
 * domain, so the command must be allowed there.
 */
export function interactiveFocusOwnsEnter(): boolean {
  const el = document.activeElement as HTMLElement | null;
  if (el === null) return false;
  if (el === document.body || el === document.documentElement) return false;
  // With keyboard navigation OFF, controls no longer own Enter activation;
  // only text-entry fields still own the key for typing/form submission.
  if (!isKeyboardCardNavigationEnabled()) return isTextEditableTarget(el);
  return el.closest(INTERACTIVE_SELECTOR) !== null;
}

/**
 * True when there is a segment to skip right now.
 *
 * Exported because the Enter command must be a NO-OP otherwise: `Enter` is a
 * global chord with no context, so pressing it on the queue panel with no
 * prompt open must not seek anywhere.
 */
export function hasSkipPromptTarget(): boolean {
  return useSkipSegmentsStore.getState().activePrompt !== null;
}

/**
 * Skip the segment the manual-mode prompt is offering.
 *
 * Two gates, both load-bearing:
 * - no prompt → no-op. A stray Enter must never move the playhead.
 * - a focused interactive element → no-op here. `match` already refuses that
 *   case, but the registry SKIPS `match` once the user has rebound the command
 *   (the override pass matches the stored chord instead), so the same guard has
 *   to exist on the action itself. When the user focused the pill and pressed
 *   Enter, the button's native activation runs `skipPromptNow` through its click
 *   handler, so the skip still happens exactly once.
 *
 * No `systemLocked`: Enter is a locked DECISION (no other command may claim it)
 * but a rebindable BINDING — the user is allowed to move it in Settings.
 */
export const SKIP_COMMANDS: readonly PlayerCommand[] = [
  {
    id: PLAYER_COMMAND_IDS.PLAYER_SKIP_SEGMENT,
    labelKey: "player.command.skip_segment",
    shortcut: "Enter",
    preventDefault: true,
    defaultBindings: [{ key: "Enter" }],
    match: (e) =>
      noModifiers(e) &&
      !e.shiftKey &&
      e.key === "Enter" &&
      !interactiveFocusOwnsEnter(),
    run: () => {
      if (interactiveFocusOwnsEnter()) return;
      if (!hasSkipPromptTarget()) return;
      skipPromptNow();
    },
  },
];
