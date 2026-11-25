/**
 * The user's stored chord choices, and the pure rules that guard every edit.
 *
 * WHY this layer exists at all: `PlayerCommand.match` is a closure the user can
 * never edit, and `defaultBindings` is data the registry ships. A rebind is
 * therefore a THIRD fact — "what this account wants" — that must be stored apart
 * from both, resolved on top of the defaults, and validated before it is allowed
 * to exist. Everything here is a pure transform: no storage, no clock, no
 * logging. `storage.ts` owns persistence; the resolver (S4) owns matching; the
 * settings screen (S5) owns pixels. One rule set, three thin consumers.
 *
 * The record is keyed by `PlayerCommandId`, but the index signature is `string`
 * so a JSON round-trip needs no casting. An entry whose key is not in the
 * command vocabulary is dropped when READ (`storage.ts`), so a consumer may
 * iterate the record safely; a caller that needs the command itself should
 * still walk `PLAYER_COMMAND_IDS`.
 *
 * Presence vs. truthiness is the load-bearing distinction in this file: an
 * EXPLICIT `[]` means "this command has no chord" and must survive, while an
 * ABSENT key means "never overridden, use the defaults". Those two states look
 * nearly identical in JavaScript and mean opposite things to a user.
 */
import { COMMAND_DEFINITIONS } from "../definitions";
import type { PlayerCommand, PlayerCommandId } from "../ids";
import { commandById } from "../registry";
import {
  MAX_BINDING_KEYS,
  bindingKeyCount,
  isBindingShapeValid,
  sameBinding,
  type KeyBinding,
} from "./binding";
import { findReservedChord, type ReservedReason } from "./reserved";

/**
 * How many ALTERNATIVE chords one command may own. Deliberately its own
 * constant rather than an alias of `MAX_BINDING_KEYS`: that one caps the keys
 * INSIDE a single chord (Ctrl+Shift+S is three), this one caps how many chords a
 * command lists (F8 and Ctrl+Q are two slots). The values coincide today and the
 * limits are independent — a future four-slot list must not silently widen what
 * counts as a legal chord, and vice versa.
 */
export const MAX_BINDING_SLOTS = 3;

/** Stored choices: command id -> the command's full chord list, in slot order. */
export type ShortcutOverrides = Readonly<Record<string, readonly KeyBinding[]>>;

/**
 * Every reason an edit can be refused. Typed (not a message string) so the
 * settings screen can pick a locale key and, where useful, name the culprit.
 */
export type ShortcutRejection =
  | { kind: "reserved"; reason: ReservedReason; reasonKey: string }
  | { kind: "conflict"; commandId: PlayerCommandId; labelKey: string }
  | { kind: "locked" }
  | { kind: "cannot-remove-last" }
  | { kind: "too-many-keys"; limit: number }
  | { kind: "too-many-slots"; limit: number }
  | { kind: "invalid-shape" }
  /**
   * `slotIndex` names nothing that exists — negative, fractional, or past the
   * end of the command's current slot list. Distinct from `invalid-shape`
   * (which is about the CHORD) and from `unknown-command` (which is about the
   * id): a stale settings row can hold a valid chord for a slot that was
   * removed in another tab, and the caller must be told to re-read the state
   * rather than to fix the chord.
   */
  | { kind: "invalid-slot" }
  | { kind: "duplicate" }
  | { kind: "unknown-command"; id: string };

export type ShortcutChange =
  | { ok: true; overrides: ShortcutOverrides }
  | { ok: false; rejection: ShortcutRejection };

/**
 * The shared empty record. `resetAll` hands this exact reference back on every
 * call so a React consumer comparing by identity sees "nothing changed".
 */
const NO_OVERRIDES: ShortcutOverrides = Object.freeze({});

/**
 * Own-property test, not `??`. `overrides[id] ?? defaults` would be WRONG: an
 * explicit empty array is a legitimate stored value ("no chord"), and only the
 * key's PRESENCE may decide whether the defaults apply.
 */
function hasOverride(
  id: PlayerCommandId,
  overrides: ShortcutOverrides,
): boolean {
  return Object.prototype.hasOwnProperty.call(overrides, id);
}

/**
 * The registry's lookup, converted into a value. `commandById` THROWS for an
 * unknown id; a settings screen driven by stale or hand-edited state must get a
 * typed rejection instead of an exception crossing the UI boundary.
 */
function findCommand(id: PlayerCommandId): PlayerCommand | null {
  try {
    return commandById(id);
  } catch {
    // The only documented failure of commandById is the unknown-id throw, and
    // both public lookups below validate the id the same way, so there is no
    // second case to classify here.
    return null;
  }
}

function reject(rejection: ShortcutRejection): ShortcutChange {
  return { ok: false, rejection };
}

/** Copy-on-write: the input record is never mutated. */
function withOverride(
  id: PlayerCommandId,
  bindings: readonly KeyBinding[],
  overrides: ShortcutOverrides,
): ShortcutChange {
  return { ok: true, overrides: { ...overrides, [id]: bindings } };
}

/** How many leading slots of this command are the registry's own chords. */
function defaultSlotCount(command: PlayerCommand): number {
  return command.defaultBindings?.length ?? 0;
}

/**
 * Chord-level validation shared by set and add, in the order the toast should
 * report.
 *
 * The key-count check runs BEFORE `isBindingShapeValid` even though the shape
 * check folds the same ceiling into `false`: reusing that `false` would report
 * "invalid chord" for a four-key chord and the user would never learn the
 * limit. Two distinct rejection kinds exist precisely so the message can differ.
 */
function checkBinding(binding: KeyBinding): ShortcutRejection | null {
  if (bindingKeyCount(binding) > MAX_BINDING_KEYS) {
    return { kind: "too-many-keys", limit: MAX_BINDING_KEYS };
  }
  if (!isBindingShapeValid(binding)) return { kind: "invalid-shape" };
  const reserved = findReservedChord(binding);
  if (reserved !== null) {
    return {
      kind: "reserved",
      reason: reserved.reason,
      reasonKey: reserved.reasonKey,
    };
  }
  return null;
}

/**
 * Effective chords: the stored override when the key is PRESENT (including an
 * explicit empty array), otherwise the command's defaults.
 *
 * Throws for an unknown id, exactly like `commandById` — the command is looked
 * up first so an override cannot conjure a command that does not exist.
 */
export function resolveBindings(
  id: PlayerCommandId,
  overrides: ShortcutOverrides,
): readonly KeyBinding[] {
  const command = commandById(id);
  if (hasOverride(id, overrides)) {
    // `?? []` only satisfies `noUncheckedIndexedAccess`; presence was already
    // decided above, and JSON cannot store `undefined` as a value.
    return overrides[id] ?? [];
  }
  return command.defaultBindings ?? [];
}

/**
 * Replace ONE slot. Editing slot 0 of a single-slot command is legal (decision
 * #5): the user is changing the chord, not removing the command's only way in.
 *
 * Validation order is fixed so the same bad input always yields the same
 * message: unknown command -> slot range -> chord shape/count/reserved ->
 * locked default -> duplicate within the command -> conflict with another
 * command. The slot-range check sits before the chord checks because it is an
 * argument-shape problem: `locked` and `duplicate` are both defined relative to
 * a slot that must exist first.
 */
export function setBinding(
  id: PlayerCommandId,
  slotIndex: number,
  binding: KeyBinding,
  overrides: ShortcutOverrides,
): ShortcutChange {
  const command = findCommand(id);
  if (command === null) return reject({ kind: "unknown-command", id });

  const current = resolveBindings(id, overrides);
  if (
    !Number.isInteger(slotIndex) ||
    slotIndex < 0 ||
    slotIndex >= current.length
  ) {
    return reject({ kind: "invalid-slot" });
  }

  const bindingRejection = checkBinding(binding);
  if (bindingRejection !== null) return reject(bindingRejection);

  if (command.systemLocked === true && slotIndex < defaultSlotCount(command)) {
    return reject({ kind: "locked" });
  }

  const duplicate = current.some(
    (existing, index) => index !== slotIndex && sameBinding(existing, binding),
  );
  if (duplicate) return reject({ kind: "duplicate" });

  const owner = findBindingOwner(binding, overrides, id);
  if (owner !== null) {
    return reject({
      kind: "conflict",
      commandId: owner.id,
      labelKey: owner.labelKey,
    });
  }

  return withOverride(
    id,
    current.map((existing, index) =>
      index === slotIndex ? binding : existing,
    ),
    overrides,
  );
}

/**
 * Append a new slot, up to `MAX_BINDING_SLOTS`.
 *
 * This is the ONLY edit a `systemLocked` command accepts beyond its defaults:
 * the appended chord is owned by the registry, so the hard-coded listener
 * elsewhere keeps working while the user still gains a chord (decision #6).
 */
export function addBinding(
  id: PlayerCommandId,
  binding: KeyBinding,
  overrides: ShortcutOverrides,
): ShortcutChange {
  const command = findCommand(id);
  if (command === null) return reject({ kind: "unknown-command", id });

  const current = resolveBindings(id, overrides);

  const bindingRejection = checkBinding(binding);
  if (bindingRejection !== null) return reject(bindingRejection);

  if (current.some((existing) => sameBinding(existing, binding))) {
    return reject({ kind: "duplicate" });
  }

  const owner = findBindingOwner(binding, overrides, id);
  if (owner !== null) {
    return reject({
      kind: "conflict",
      commandId: owner.id,
      labelKey: owner.labelKey,
    });
  }

  // Checked last on purpose: a chord the user cannot own is worth reporting
  // before "this row is already full", and the row's fullness is visible on
  // screen anyway.
  if (current.length >= MAX_BINDING_SLOTS) {
    return reject({ kind: "too-many-slots", limit: MAX_BINDING_SLOTS });
  }

  return withOverride(id, [...current, binding], overrides);
}

/**
 * Remove one slot.
 *
 * Two independent guards, both required even though S5 hides the ✕ for each:
 *  - a locked command's DEFAULT slot is backed by a listener outside this
 *    registry, so removing it would leave that chord firing from nowhere;
 *  - the LAST slot is refused for ordinary commands, because a command with no
 *    chord is indistinguishable in the UI from one that never had any, and the
 *    user would silently lose the shortcut they use most.
 *
 * `locked` wins over `cannot-remove-last` when both apply: the removal is
 * impossible for a reason the count has no bearing on, and that is the reason
 * worth showing.
 */
export function removeBinding(
  id: PlayerCommandId,
  slotIndex: number,
  overrides: ShortcutOverrides,
): ShortcutChange {
  const command = findCommand(id);
  if (command === null) return reject({ kind: "unknown-command", id });

  const current = resolveBindings(id, overrides);
  if (
    !Number.isInteger(slotIndex) ||
    slotIndex < 0 ||
    slotIndex >= current.length
  ) {
    return reject({ kind: "invalid-slot" });
  }

  if (command.systemLocked === true && slotIndex < defaultSlotCount(command)) {
    return reject({ kind: "locked" });
  }

  if (current.length === 1) return reject({ kind: "cannot-remove-last" });

  return withOverride(
    id,
    current.filter((_existing, index) => index !== slotIndex),
    overrides,
  );
}

/**
 * Drop this command's override, returning to the registry defaults.
 *
 * The SAME reference comes back when there was nothing to drop, so a React
 * consumer can skip a re-render on a no-op reset.
 */
export function resetCommand(
  id: PlayerCommandId,
  overrides: ShortcutOverrides,
): ShortcutOverrides {
  if (!hasOverride(id, overrides)) return overrides;
  const next: Record<string, readonly KeyBinding[]> = {};
  for (const [key, bindings] of Object.entries(overrides)) {
    if (key !== id) next[key] = bindings;
  }
  return next;
}

/** Drop every override. Always the shared frozen empty record. */
export function resetAll(): ShortcutOverrides {
  return NO_OVERRIDES;
}

/**
 * Which OTHER command already owns this chord, or `null` when it is free.
 *
 * Reads through `resolveBindings` on purpose: a conflict can hide in an
 * override (the user moved Ctrl+S elsewhere) or in an untouched default (it is
 * still Ctrl+S for SNAPSHOT). Scanning the registry in declaration order makes
 * the reported owner deterministic when a corrupted payload holds duplicates.
 */
export function findBindingOwner(
  binding: KeyBinding,
  overrides: ShortcutOverrides,
  excludeId: PlayerCommandId,
): PlayerCommand | null {
  for (const command of COMMAND_DEFINITIONS) {
    if (command.id === excludeId) continue;
    for (const existing of resolveBindings(command.id, overrides)) {
      if (sameBinding(existing, binding)) return command;
    }
  }
  return null;
}
