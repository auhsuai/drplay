/**
 * The rules a chord edit must satisfy, and the two states that look alike.
 *
 * Node environment: nothing here touches the DOM. The registry's commands are
 * imported for their DATA (`defaultBindings`, `systemLocked`), which is exactly
 * the layer this file governs.
 */
import { describe, expect, it } from "vitest";
import type { PlayerCommandId } from "../ids";
import { PLAYER_COMMAND_IDS } from "../ids";
import { sameBinding, type KeyBinding } from "./binding";
import {
  MAX_BINDING_SLOTS,
  addBinding,
  findBindingOwner,
  removeBinding,
  resetAll,
  resetCommand,
  resolveBindings,
  setBinding,
  type ShortcutChange,
  type ShortcutOverrides,
  type ShortcutRejection,
} from "./override";

/** Chords no command and no reserved surface owns. */
const F9: KeyBinding = { key: "F9" };
const F10: KeyBinding = { key: "F10" };
const F11: KeyBinding = { key: "F11" };
/** A key that exists but is on no chord at all, for "free chord" assertions. */
const FREE: KeyBinding = { key: "F24" };

const MUTE = PLAYER_COMMAND_IDS.PLAYER_MUTE;
const QUEUE = PLAYER_COMMAND_IDS.PLAYER_QUEUE_TOGGLE;
const PIP = PLAYER_COMMAND_IDS.PLAYER_PIP_TOGGLE;
const PLAYMODE = PLAYER_COMMAND_IDS.PLAYER_PLAYMODE_CYCLE;
const ZOOM_IN = PLAYER_COMMAND_IDS.PLAYER_ZOOM_IN;
const SNAPSHOT = PLAYER_COMMAND_IDS.PLAYER_SNAPSHOT;

/** An id that is not in the vocabulary, for the unknown-command path. */
const UNKNOWN_ID = "PLAYER_DOES_NOT_EXIST" as PlayerCommandId;

function expectOk(change: ShortcutChange): ShortcutOverrides {
  if (!change.ok) {
    throw new Error(
      `expected an accepted change, got ${change.rejection.kind}`,
    );
  }
  return change.overrides;
}

function expectRejection(change: ShortcutChange): ShortcutRejection {
  if (change.ok) throw new Error("expected a rejection, but the edit applied");
  return change.rejection;
}

function slotsOf(overrides: ShortcutOverrides, id: PlayerCommandId) {
  return overrides[id] ?? [];
}

describe("resolveBindings — presence of the key decides, not truthiness", () => {
  it("returns the registry defaults when the command was never overridden", () => {
    expect(resolveBindings(MUTE, {})).toEqual([{ key: "m" }]);
  });

  it("returns the stored override when one exists", () => {
    expect(resolveBindings(MUTE, { [MUTE]: [F9] })).toEqual([F9]);
  });

  it("an EXPLICIT empty override means no chord — not the defaults", () => {
    // The load-bearing case (decision #9): "[]" is a stored decision and must
    // not be mistaken for "unset", or removing a chord would resurrect it.
    const resolved = resolveBindings(MUTE, { [MUTE]: [] });
    expect(resolved).toEqual([]);
    expect(resolved).not.toEqual([{ key: "m" }]);
  });

  it("a command whose defaults are [] resolves to []", () => {
    expect(resolveBindings(PLAYMODE, {})).toEqual([]);
  });
});

describe("setBinding — editing a single slot is always legal", () => {
  it("replaces slot 0 of a one-slot command (decision #5)", () => {
    const next = expectOk(setBinding(MUTE, 0, F9, {}));
    expect(slotsOf(next, MUTE)).toEqual([F9]);
  });

  it("returns a NEW record and leaves the input untouched", () => {
    const before: ShortcutOverrides = { [QUEUE]: [{ key: "F8" }] };
    const next = expectOk(setBinding(MUTE, 0, F9, before));

    expect(next).not.toBe(before);
    expect(before).toEqual({ [QUEUE]: [{ key: "F8" }] });
    // The untouched command keeps its override, so copy-on-write is shallow but
    // complete: nothing is lost, nothing is shared-by-reference.
    expect(slotsOf(next, QUEUE)).toEqual([{ key: "F8" }]);
  });

  it("keeps the other slots of a multi-slot command in place", () => {
    const next = expectOk(setBinding(QUEUE, 1, F10, {}));
    expect(slotsOf(next, QUEUE).map((binding) => binding.key)).toEqual([
      "F8",
      "F10",
    ]);
  });

  it("allows setting an appended slot of a locked command (decision #6)", () => {
    const pip: ShortcutOverrides = {
      [PIP]: [{ key: "p", ctrl: true }, F9],
    };
    const next = expectOk(setBinding(PIP, 1, F10, pip));
    expect(slotsOf(next, PIP)).toEqual([{ key: "p", ctrl: true }, F10]);
  });
});

describe("setBinding — every rejection kind", () => {
  it("unknown-command when the id is not in the vocabulary", () => {
    expect(expectRejection(setBinding(UNKNOWN_ID, 0, F9, {}))).toEqual({
      kind: "unknown-command",
      id: UNKNOWN_ID,
    });
  });

  it("invalid-slot when the slot index does not exist", () => {
    // A stale settings row can hold a valid chord for a slot that is gone; the
    // chord is fine, the POSITION is not.
    expect(expectRejection(setBinding(MUTE, 5, F9, {}))).toEqual({
      kind: "invalid-slot",
    });
    expect(expectRejection(setBinding(MUTE, -1, F9, {}))).toEqual({
      kind: "invalid-slot",
    });
    expect(expectRejection(setBinding(MUTE, 0.5, F9, {}))).toEqual({
      kind: "invalid-slot",
    });
  });

  it("invalid-shape for a chord that cannot be a binding", () => {
    expect(expectRejection(setBinding(MUTE, 0, { key: "" }, {}))).toEqual({
      kind: "invalid-shape",
    });
  });

  it("too-many-keys carries the limit so the toast can name it", () => {
    expect(
      expectRejection(
        setBinding(
          MUTE,
          0,
          { key: "s", ctrl: true, shift: true, alt: true },
          {},
        ),
      ),
    ).toEqual({ kind: "too-many-keys", limit: 3 });
  });

  it("reserved carries the reason and the locale key", () => {
    expect(expectRejection(setBinding(MUTE, 0, { key: "Escape" }, {}))).toEqual(
      {
        kind: "reserved",
        reason: "overlay-close",
        reasonKey: "shortcuts.reserved.overlay_close",
      },
    );
  });

  it("locked for a default slot of a system-locked command (decision #6)", () => {
    expect(
      expectRejection(
        setBinding(PIP, 0, { key: "p", ctrl: true, shift: true }, {}),
      ),
    ).toEqual({ kind: "locked" });
  });

  it("duplicate when the chord already owns another slot of the same command", () => {
    // QUEUE owns F8 (slot 0) and Ctrl+Q (slot 1); moving F8 onto slot 1 would
    // leave the row with the same chord twice.
    expect(expectRejection(setBinding(QUEUE, 1, { key: "F8" }, {}))).toEqual({
      kind: "duplicate",
    });
  });

  it("conflict names the OTHER command that owns the chord", () => {
    expect(
      expectRejection(setBinding(MUTE, 0, { key: "s", ctrl: true }, {})),
    ).toEqual({
      kind: "conflict",
      commandId: SNAPSHOT,
      labelKey: "player.command.snapshot",
    });
  });

  it("re-asserting a command's own chord on the same slot is not a duplicate", () => {
    const next = expectOk(setBinding(MUTE, 0, { key: "m" }, {}));
    expect(slotsOf(next, MUTE)).toEqual([{ key: "m" }]);
  });
});

describe("addBinding — append, with the slot cap", () => {
  it("appends a second slot", () => {
    const next = expectOk(addBinding(MUTE, F9, {}));
    expect(slotsOf(next, MUTE)).toEqual([{ key: "m" }, F9]);
  });

  it("binds a command that had no chord at all (decision #4)", () => {
    const next = expectOk(addBinding(PLAYMODE, F9, {}));
    expect(slotsOf(next, PLAYMODE)).toEqual([F9]);
  });

  it("allows appending to a system-locked command (decision #6)", () => {
    const next = expectOk(addBinding(PIP, F9, {}));
    expect(slotsOf(next, PIP)).toEqual([{ key: "p", ctrl: true }, F9]);
  });

  it("rejects a 4th slot with the limit attached", () => {
    const full: ShortcutOverrides = { [MUTE]: [F9, F10, F11] };
    expect(full[MUTE]).toHaveLength(MAX_BINDING_SLOTS);
    expect(expectRejection(addBinding(MUTE, { key: "F13" }, full))).toEqual({
      kind: "too-many-slots",
      limit: MAX_BINDING_SLOTS,
    });
  });

  it("rejects a chord the command already lists", () => {
    expect(expectRejection(addBinding(MUTE, { key: "m" }, {}))).toEqual({
      kind: "duplicate",
    });
  });
});

describe("removeBinding — the last slot is not removable", () => {
  it("2 slots -> 1 slot is allowed", () => {
    const next = expectOk(removeBinding(QUEUE, 1, {}));
    expect(slotsOf(next, QUEUE)).toEqual([{ key: "F8" }]);
  });

  it("1 slot -> rejected, so a command never loses its only chord (decision #4)", () => {
    expect(expectRejection(removeBinding(MUTE, 0, {}))).toEqual({
      kind: "cannot-remove-last",
    });
  });

  it("a locked default slot is rejected even when other slots exist", () => {
    const pip: ShortcutOverrides = {
      [PIP]: [{ key: "p", ctrl: true }, F9],
    };
    expect(expectRejection(removeBinding(PIP, 0, pip))).toEqual({
      kind: "locked",
    });
  });

  it("a slot ADDED to a locked command is removable (decision #6)", () => {
    const pip: ShortcutOverrides = {
      [PIP]: [{ key: "p", ctrl: true }, F9],
    };
    const next = expectOk(removeBinding(PIP, 1, pip));
    expect(slotsOf(next, PIP)).toEqual([{ key: "p", ctrl: true }]);
  });

  it("out-of-range slot index is invalid-slot, not a silent no-op", () => {
    expect(expectRejection(removeBinding(QUEUE, 9, {}))).toEqual({
      kind: "invalid-slot",
    });
  });
});

describe("findBindingOwner — one chord, one command", () => {
  it("finds an owner among untouched defaults", () => {
    expect(findBindingOwner({ key: "s", ctrl: true }, {}, MUTE)?.id).toBe(
      SNAPSHOT,
    );
  });

  it("finds an owner that only exists because of an override", () => {
    const overrides = expectOk(setBinding(MUTE, 0, F9, {}));
    expect(findBindingOwner(F9, overrides, QUEUE)?.id).toBe(MUTE);
  });

  it("returns null for a chord nobody owns", () => {
    expect(findBindingOwner(FREE, {}, MUTE)).toBeNull();
  });

  it("skips the excluded command, so a command never conflicts with itself", () => {
    expect(findBindingOwner({ key: "m" }, {}, MUTE)).toBeNull();
  });

  it("names the queue alias owner for both of its chords (decision #7)", () => {
    // F8 and Ctrl+Q belong to the SAME command; a user rebinding onto either
    // must be told which row already holds it.
    expect(expectRejection(addBinding(MUTE, { key: "F8" }, {}))).toEqual({
      kind: "conflict",
      commandId: QUEUE,
      labelKey: "player.command.queue_toggle",
    });
    expect(
      expectRejection(addBinding(MUTE, { key: "q", ctrl: true }, {})),
    ).toEqual({
      kind: "conflict",
      commandId: QUEUE,
      labelKey: "player.command.queue_toggle",
    });
  });
});

describe("reset — identity when nothing changes", () => {
  it("resetCommand returns the SAME record when the command has no override", () => {
    const overrides: ShortcutOverrides = {};
    expect(resetCommand(MUTE, overrides)).toBe(overrides);
  });

  it("resetCommand returns a new record and drops only that key", () => {
    const overrides: ShortcutOverrides = { [MUTE]: [F9], [QUEUE]: [F10] };
    const next = resetCommand(MUTE, overrides);

    expect(next).not.toBe(overrides);
    expect(Object.prototype.hasOwnProperty.call(next, MUTE)).toBe(false);
    expect(slotsOf(next, QUEUE)).toEqual([F10]);
    expect(slotsOf(overrides, MUTE)).toEqual([F9]);
  });

  it("resetCommand restores the defaults, including the ones a locked command owns", () => {
    const overrides: ShortcutOverrides = {
      [PIP]: [{ key: "p", ctrl: true }, F9],
    };
    expect(resolveBindings(PIP, resetCommand(PIP, overrides))).toEqual([
      { key: "p", ctrl: true },
    ]);
  });

  it("resetAll is the same empty record on every call", () => {
    const first = resetAll();
    expect(first).toEqual({});
    expect(resetAll()).toBe(first);
  });
});

describe("multi-spelling commands keep their slots independent", () => {
  it("ZOOM_IN resolves to two slots that are NOT the same chord", () => {
    const zoomIn = resolveBindings(ZOOM_IN, {});
    expect(zoomIn).toHaveLength(2);
    const [first, second] = zoomIn;
    if (first === undefined || second === undefined) {
      throw new Error("ZOOM_IN must declare two bindings");
    }
    // Ctrl+= and Ctrl+Shift++ describe two DIFFERENT physical keydowns, so
    // neither the duplicate guard nor the conflict scan may collapse them.
    expect(sameBinding(first, second)).toBe(false);
    expect(first).toEqual({ key: "=", ctrl: true });
    expect(second).toEqual({ key: "+", ctrl: true, shift: true });
  });

  it("removing one spelling leaves exactly the other", () => {
    const next = expectOk(removeBinding(ZOOM_IN, 1, {}));
    expect(slotsOf(next, ZOOM_IN)).toEqual([{ key: "=", ctrl: true }]);
  });
});
