import { COMMAND_DEFINITIONS } from "./definitions";
import type { PlayerCommand, PlayerCommandId } from "./ids";
import { formatBindings, matchesBinding } from "./shortcuts/binding";
import { getOverrides } from "./shortcuts/activeOverrides";
import { resolveBindings, type ShortcutOverrides } from "./shortcuts/override";

function isEditableFocus(): boolean {
  const activeEl = document.activeElement as HTMLElement | null;
  return (
    activeEl?.tagName === "INPUT" ||
    activeEl?.tagName === "TEXTAREA" ||
    activeEl?.isContentEditable === true
  );
}

/**
 * Own-property test, not `??` and not a length check: an EXPLICIT `[]` override
 * means "this command has no chord" and must be honoured, while an ABSENT key
 * means "never overridden, keep using the defaults". Testing presence is the
 * only way to tell those apart — `overrides[id]` is `undefined` for the absent
 * case and `[]` (falsy-but-present) for the deliberate one.
 */
function hasOwn(id: PlayerCommandId, overrides: ShortcutOverrides): boolean {
  return Object.prototype.hasOwnProperty.call(overrides, id);
}

export const PLAYER_COMMANDS: readonly PlayerCommand[] = COMMAND_DEFINITIONS;

const COMMANDS_BY_ID = new Map<PlayerCommandId, PlayerCommand>(
  COMMAND_DEFINITIONS.map((command) => [command.id, command]),
);

export function commandById(id: PlayerCommandId): PlayerCommand {
  const command = COMMANDS_BY_ID.get(id);
  if (!command) throw new Error(`Unknown player command id: ${id}`);
  return command;
}

/**
 * The label the menu shows for this command. Two sources, on purpose:
 *
 *  - an OVERRIDDEN command renders its resolved bindings joined with " / " in
 *    slot order, so a rebind (or an added slot) is visible the next time the
 *    menu opens. An explicit `[]` renders "" — the same placeholder an unbound
 *    command shows.
 *  - a command the user never touched keeps `command.shortcut`, the curated
 *    label the registry ships.
 *
 * WHY the untouched case does not simply call `formatBindings` as well: that
 * label carries information a `KeyBinding` cannot represent. The six seek
 * commands read "\u2192 5s" / "Shift+\u2191 60s" — the STEP is part of what the
 * user is told, and `formatBindings` necessarily drops it to "\u2192". Deriving
 * those labels would silently strip the step from six menu rows, which is a
 * regression for every user who never rebinds. The curated string is the richer
 * description of the DEFAULT; the binding list is the correct description of a
 * CHOICE. Each is used where it is strictly more informative.
 */
export function shortcutFor(id: PlayerCommandId): string {
  const overrides = getOverrides();
  if (!hasOwn(id, overrides)) return commandById(id).shortcut;
  return formatBindings(resolveBindings(id, overrides));
}

/**
 * Resolve the command for a keydown, or undefined when none applies.
 *
 * Guards, in order: editable focus swallows everything; then TWO passes over
 * the registry in declaration order.
 *
 * WHY two passes, and why the overridden one goes first: a command whose key is
 * PRESENT in the snapshot has been explicitly chosen by the user, so its
 * resolved binding list is authoritative and `command.match` is skipped
 * entirely. Skipping it is what makes a rebind real — otherwise the old chord
 * would keep firing because the matcher, which the user cannot edit, still
 * accepts it. It also means an explicit `[]` makes the command unreachable by
 * keyboard, which is the correct reading of "no chord".
 *
 * The overridden pass runs BEFORE the default pass so the user's explicit
 * choice wins. Write-time validation rejects a chord another command already
 * owns, so a collision here should be impossible; a stale or hand-imported
 * payload can still produce one, and when it does the deliberate choice must
 * beat the default it shadowed.
 *
 * The repeat guard is unchanged in both passes and RETURNS undefined rather
 * than continuing: a held key on a discrete toggle is a "no", not a reason to
 * look for a repeatable command that happens to share the chord. Only the
 * commands that opt in (`repeatable`) accept a held key.
 */
export function findCommandForEvent(
  event: KeyboardEvent,
): PlayerCommand | undefined {
  if (isEditableFocus()) return undefined;

  // One read per event: the snapshot cannot change between the two passes, so
  // both must see the same record or a commit mid-scan could skip a command.
  const overrides = getOverrides();

  for (const command of COMMAND_DEFINITIONS) {
    if (!hasOwn(command.id, overrides)) continue;
    for (const binding of resolveBindings(command.id, overrides)) {
      if (!matchesBinding(event, binding)) continue;
      if (event.repeat && command.repeatable !== true) return undefined;
      return command;
    }
  }

  for (const command of COMMAND_DEFINITIONS) {
    if (hasOwn(command.id, overrides)) continue;
    if (!command.match(event)) continue;
    if (event.repeat && command.repeatable !== true) return undefined;
    return command;
  }

  return undefined;
}
