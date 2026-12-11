import { PLAYER_COMMAND_IDS } from "../../player/commands/ids";
import { matchesBinding } from "../../player/commands/shortcuts/binding";
import { getOverrides } from "../../player/commands/shortcuts/activeOverrides";
import { resolveBindings } from "../../player/commands/shortcuts/override";

/**
 * Does this keydown activate the PiP toggle (the "return" chord inside PiP)?
 *
 * Read from the registry at EVENT time, not from a render value: the keydown
 * listeners below must keep a stable identity (they are re-registered only when
 * `revealControls` changes, and `pip-state` arrives several times a second), so
 * the override snapshot must not become a dependency. `getOverrides` is a
 * plain module function, so reading it inside the callback sees the freshest
 * snapshot without touching React.
 *
 * Resolving the bindings instead of hard-coding Ctrl+P is what makes a rebind
 * reach this window at all. The command is `systemLocked`, so its Ctrl+P
 * default is ALWAYS in the resolved list — a user cannot remove it and lock
 * themselves out of the only keyboard exit from the floating window — and an
 * ADDED chord is carried in that same list, so it works here for free.
 */
export function isPipToggleChord(event: KeyboardEvent): boolean {
  const bindings = resolveBindings(
    PLAYER_COMMAND_IDS.PLAYER_PIP_TOGGLE,
    getOverrides(),
  );
  return bindings.some((binding) => matchesBinding(event, binding));
}

/**
 * Whether a manual-mode skip prompt is currently on offer in THIS window.
 *
 * Module-scope on purpose. The capture-phase blocker below is registered inside
 * an effect that depends on `revealControls`; making the prompt a React
 * dependency would re-register that listener on every `pip-state` publish
 * (~4/s), and a key pressed in the gap between teardown and re-registration
 * would reach the app. A plain module boolean is read at EVENT time, so it needs
 * no dependency and can never be stale between renders. The bridge is its only
 * writer (`setPipSkipPromptPresent`) because that is where the payload arrives.
 */
let pipSkipPromptPresent = false;

/** Written by `usePipWindowBridge` on every `pip-state` arrival. */
export function setPipSkipPromptPresent(present: boolean): void {
  pipSkipPromptPresent = present;
}

/**
 * `Enter` with no modifier, i.e. exactly the key the skip prompt advertises
 * (`skip_segments.prompt.key`). Shift+Enter and the modifier variants are NOT
 * this key: they keep the blanket block, so a stray chord cannot trigger a skip.
 */
function isPipSkipEnterKey(event: KeyboardEvent): boolean {
  return (
    event.key === "Enter" &&
    !event.ctrlKey &&
    !event.altKey &&
    !event.metaKey &&
    !event.shiftKey
  );
}

/**
 * The capture blocker's second exception, as ONE pure predicate.
 *
 * Exported because the decision is the whole contract of the exception and it is
 * otherwise only reachable through the ordering of two window listeners on the
 * same target (where `preventDefault` is invisible: our own bubble-phase handler
 * cancels the event either way). Testing the predicate pins both halves — the
 * key shape AND the "only while a prompt is on offer" gate — without asserting
 * on that ordering.
 */
export function shouldPassPipSkipEnterKey(event: KeyboardEvent): boolean {
  return pipSkipPromptPresent && isPipSkipEnterKey(event);
}
