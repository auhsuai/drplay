// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  MAX_BINDING_KEYS,
  MODIFIER_KEYS,
  NAMED_KEYS,
  bindingFromEvent,
  bindingKeyCount,
  formatBinding,
  formatBindings,
  isBindingShapeValid,
  matchesBinding,
  normalizeKey,
  sameBinding,
  type KeyBinding,
} from "./binding";

function keyEvent(key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  return new KeyboardEvent("keydown", { key, ...init });
}

describe("normalizeKey", () => {
  it("lower-cases single letters so CapsLock and Shift produce one binding", () => {
    expect(normalizeKey("N")).toBe("n");
    expect(normalizeKey("n")).toBe("n");
    expect(normalizeKey("Z")).toBe("z");
    expect(normalizeKey("A")).toBe("a");
  });

  it("maps the invisible space character to the named token Space", () => {
    // A raw " " is invisible in a label and easy to lose through JSON, so the
    // canonical form is the word "Space".
    expect(normalizeKey(" ")).toBe("Space");
    expect(normalizeKey("Space")).toBe("Space");
  });

  it("keeps the arrow keys in their canonical spelling", () => {
    expect(normalizeKey("ArrowUp")).toBe("ArrowUp");
    expect(normalizeKey("ArrowDown")).toBe("ArrowDown");
    expect(normalizeKey("ArrowLeft")).toBe("ArrowLeft");
    expect(normalizeKey("ArrowRight")).toBe("ArrowRight");
  });

  it("keeps the named editing keys as they are", () => {
    expect(normalizeKey("Escape")).toBe("Escape");
    expect(normalizeKey("Enter")).toBe("Enter");
    expect(normalizeKey("Tab")).toBe("Tab");
    expect(normalizeKey("Backspace")).toBe("Backspace");
    expect(normalizeKey("Delete")).toBe("Delete");
    expect(normalizeKey("Home")).toBe("Home");
    expect(normalizeKey("End")).toBe("End");
    expect(normalizeKey("PageUp")).toBe("PageUp");
    expect(normalizeKey("PageDown")).toBe("PageDown");
  });

  it("normalises every function key F1..F24 to the browser's spelling", () => {
    for (let index = 1; index <= 24; index += 1) {
      expect(normalizeKey(`F${String(index)}`)).toBe(`F${String(index)}`);
    }
    // Hand-written data (S2 defaultBindings, a future JSON payload) may spell
    // the same key in lower case; it must land on one canonical form.
    expect(normalizeKey("f8")).toBe("F8");
    expect(normalizeKey("f24")).toBe("F24");
  });

  it("preserves punctuation exactly, because = and + are different keys", () => {
    const punctuation = [
      "[",
      "]",
      "=",
      "-",
      ",",
      ".",
      "/",
      ";",
      "'",
      "\\",
      "`",
    ];
    for (const key of punctuation) {
      expect(normalizeKey(key)).toBe(key);
    }
    expect(normalizeKey("=")).not.toBe(normalizeKey("+"));
  });

  it("preserves digits", () => {
    for (let digit = 0; digit <= 9; digit += 1) {
      expect(normalizeKey(String(digit))).toBe(String(digit));
    }
  });

  it("preserves legacy single-word aliases in one spelling", () => {
    // Old engines report these spellings; normalising them keeps a binding
    // written today comparable with an event from any surface.
    expect(normalizeKey("Esc")).toBe("Escape");
    expect(normalizeKey("Spacebar")).toBe("Space");
    expect(normalizeKey("Left")).toBe("ArrowLeft");
    expect(normalizeKey("Down")).toBe("ArrowDown");
  });

  it("falls back to the raw string for anything unrecognised (never throws)", () => {
    expect(normalizeKey("Dead")).toBe("Dead");
    expect(normalizeKey("Unidentified")).toBe("Unidentified");
    expect(normalizeKey("F25")).toBe("F25");
  });

  it("handles the empty string", () => {
    expect(normalizeKey("")).toBe("");
  });

  it("is idempotent, which is what makes normalising both sides of a compare safe", () => {
    const raw = ["N", " ", "ArrowRight", "Escape", "f8", "[", "0", "Dead", ""];
    for (const key of raw) {
      const once = normalizeKey(key);
      expect(normalizeKey(once)).toBe(once);
    }
  });
});

describe("bindingFromEvent", () => {
  it("rejects a bare modifier press — holding Ctrl is not a chord", () => {
    for (const key of ["Control", "Shift", "Alt", "Meta", "AltGraph", "OS"]) {
      expect(bindingFromEvent(keyEvent(key))).toBeNull();
    }
  });

  it("rejects any Meta/OS-super chord: the OS swallows it", () => {
    expect(bindingFromEvent(keyEvent("p", { metaKey: true }))).toBeNull();
    expect(
      bindingFromEvent(keyEvent("s", { metaKey: true, ctrlKey: true })),
    ).toBeNull();
  });

  it("builds a plain letter binding with every modifier absent, not false", () => {
    const binding = bindingFromEvent(keyEvent("n"));
    expect(binding).toEqual({ key: "n" });
    // exactOptionalPropertyTypes: absent must be undefined so two equivalent
    // bindings compare equal instead of differing on false vs missing.
    expect(binding?.ctrl).toBeUndefined();
    expect(binding?.shift).toBeUndefined();
    expect(binding?.alt).toBeUndefined();
  });

  it("builds a three-key chord with all modifiers set", () => {
    const binding = bindingFromEvent(
      keyEvent("S", { ctrlKey: true, shiftKey: true }),
    );
    expect(binding).toEqual({ key: "s", ctrl: true, shift: true });
    expect(binding?.alt).toBeUndefined();
  });

  it("normalises the space bar into the Space token", () => {
    expect(bindingFromEvent(keyEvent(" "))).toEqual({ key: "Space" });
  });

  it("normalises named keys from the event", () => {
    expect(bindingFromEvent(keyEvent("ArrowRight", { ctrlKey: true }))).toEqual(
      { key: "ArrowRight", ctrl: true },
    );
  });
});

describe("matchesBinding", () => {
  it("matches the exact key and modifiers", () => {
    expect(matchesBinding(keyEvent("s"), { key: "s" })).toBe(true);
    expect(
      matchesBinding(keyEvent("s", { ctrlKey: true }), {
        key: "s",
        ctrl: true,
      }),
    ).toBe(true);
  });

  it("rejects a binding without shift when Shift is held", () => {
    // A chord must be exact: Ctrl+S must not fire on Ctrl+Shift+S.
    expect(
      matchesBinding(keyEvent("s", { ctrlKey: true, shiftKey: true }), {
        key: "s",
        ctrl: true,
      }),
    ).toBe(false);
  });

  it("rejects a binding that asks for ctrl when the event has none", () => {
    expect(matchesBinding(keyEvent("s"), { key: "s", ctrl: true })).toBe(false);
  });

  it("rejects a binding that asks for alt when the event has none", () => {
    expect(matchesBinding(keyEvent("ArrowLeft"), { key: "ArrowLeft" })).toBe(
      true,
    );
    expect(
      matchesBinding(keyEvent("ArrowLeft"), { key: "ArrowLeft", alt: true }),
    ).toBe(false);
  });

  it("is always false for a meta event, whatever the binding says", () => {
    expect(
      matchesBinding(keyEvent("p", { metaKey: true }), {
        key: "p",
        ctrl: true,
      }),
    ).toBe(false);
    expect(matchesBinding(keyEvent("p", { metaKey: true }), { key: "p" })).toBe(
      false,
    );
  });

  it("keeps Ctrl+0 and Ctrl+Shift+0 as different bindings", () => {
    const plainZero = keyEvent("0", { ctrlKey: true });
    // Shift+0 reports ")" on a US layout and "0" with Shift on some layouts;
    // the modifier check alone must already keep the two chords apart.
    const shiftedZero = keyEvent("0", { ctrlKey: true, shiftKey: true });
    expect(matchesBinding(plainZero, { key: "0", ctrl: true })).toBe(true);
    expect(matchesBinding(shiftedZero, { key: "0", ctrl: true })).toBe(false);
    expect(
      sameBinding(
        { key: "0", ctrl: true },
        { key: "0", ctrl: true, shift: true },
      ),
    ).toBe(false);
  });

  it("compares letters case-insensitively", () => {
    // event.key is "N" with CapsLock on; the stored binding is always lower.
    expect(matchesBinding(keyEvent("N"), { key: "n" })).toBe(true);
  });

  it("accepts a hand-written Space token and a raw space event alike", () => {
    expect(matchesBinding(keyEvent(" "), { key: "Space" })).toBe(true);
    expect(matchesBinding(keyEvent(" "), { key: " " })).toBe(true);
  });
});

describe("bindingKeyCount", () => {
  it("counts modifiers plus the main key", () => {
    expect(bindingKeyCount({ key: "n" })).toBe(1);
    expect(bindingKeyCount({ key: "h", shift: true })).toBe(2);
    expect(bindingKeyCount({ key: "s", ctrl: true, shift: true })).toBe(3);
  });

  it("counts a hypothetical four-key chord so the cap can be enforced", () => {
    expect(
      bindingKeyCount({ key: "s", ctrl: true, shift: true, alt: true }),
    ).toBe(4);
  });
});

describe("isBindingShapeValid", () => {
  it("accepts one, two and three key chords up to the cap", () => {
    expect(isBindingShapeValid({ key: "n" })).toBe(true);
    expect(isBindingShapeValid({ key: "h", shift: true })).toBe(true);
    expect(isBindingShapeValid({ key: "s", ctrl: true, shift: true })).toBe(
      true,
    );
    expect(
      isBindingShapeValid({ key: "ArrowLeft", ctrl: true, alt: true }),
    ).toBe(true);
    expect(MAX_BINDING_KEYS).toBe(3);
  });

  it("rejects a four-key chord", () => {
    expect(
      isBindingShapeValid({ key: "s", ctrl: true, shift: true, alt: true }),
    ).toBe(false);
  });

  it("rejects an empty key", () => {
    expect(isBindingShapeValid({ key: "" })).toBe(false);
    expect(isBindingShapeValid({ key: "", ctrl: true })).toBe(false);
  });

  it("rejects a bare modifier as the main key", () => {
    for (const key of ["Control", "Shift", "Alt", "Meta", "OS"]) {
      expect(isBindingShapeValid({ key })).toBe(false);
    }
  });

  it("accepts the space key once it is normalised", () => {
    expect(isBindingShapeValid({ key: " " })).toBe(true);
  });
});

describe("formatBinding", () => {
  it("renders modifiers in the repo's Ctrl, Alt, Shift order", () => {
    expect(formatBinding({ key: "s", ctrl: true })).toBe("Ctrl+S");
    expect(formatBinding({ key: "h", shift: true })).toBe("Shift+H");
    expect(formatBinding({ key: "s", ctrl: true, shift: true })).toBe(
      "Ctrl+Shift+S",
    );
    expect(formatBinding({ key: "k", ctrl: true, alt: true })).toBe(
      "Ctrl+Alt+K",
    );
    expect(
      formatBinding({ key: "s", ctrl: true, shift: true, alt: true }),
    ).toBe("Ctrl+Alt+Shift+S");
    expect(formatBinding({ key: "s", shift: true, alt: true })).toBe(
      "Alt+Shift+S",
    );
  });

  it("covers every modifier combination in one table", () => {
    // Exhaustive so a future reordering of MODIFIER_KEYS cannot silently change
    // the label of a chord users already know.
    const cases: Array<[KeyBinding, string]> = [
      [{ key: "k" }, "K"],
      [{ key: "k", ctrl: true }, "Ctrl+K"],
      [{ key: "k", alt: true }, "Alt+K"],
      [{ key: "k", shift: true }, "Shift+K"],
      [{ key: "k", ctrl: true, alt: true }, "Ctrl+Alt+K"],
      [{ key: "k", ctrl: true, shift: true }, "Ctrl+Shift+K"],
      [{ key: "k", alt: true, shift: true }, "Alt+Shift+K"],
      [{ key: "k", ctrl: true, alt: true, shift: true }, "Ctrl+Alt+Shift+K"],
    ];
    for (const [binding, expected] of cases) {
      expect(formatBinding(binding)).toBe(expected);
    }
  });

  it("renders arrows as glyphs", () => {
    expect(formatBinding({ key: "ArrowUp" })).toBe("\u2191");
    expect(formatBinding({ key: "ArrowDown" })).toBe("\u2193");
    expect(formatBinding({ key: "ArrowLeft" })).toBe("\u2190");
    expect(formatBinding({ key: "ArrowRight" })).toBe("\u2192");
    expect(formatBinding({ key: "ArrowLeft", ctrl: true, alt: true })).toBe(
      "Ctrl+Alt+\u2190",
    );
  });

  it("renders the normalised Space token and the short Esc label", () => {
    expect(formatBinding({ key: " " })).toBe("Space");
    expect(formatBinding({ key: "Space" })).toBe("Space");
    expect(formatBinding({ key: "Escape" })).toBe("Esc");
  });

  it("renders letters upper-case and keeps digits, punctuation and F-keys", () => {
    expect(formatBinding({ key: "n" })).toBe("N");
    expect(formatBinding({ key: "F8" })).toBe("F8");
    expect(formatBinding({ key: "0", ctrl: true })).toBe("Ctrl+0");
    expect(formatBinding({ key: "=", ctrl: true })).toBe("Ctrl+=");
    expect(formatBinding({ key: "-", ctrl: true })).toBe("Ctrl+-");
    expect(formatBinding({ key: "[" })).toBe("[");
  });

  it("never leaves a dangling plus for an empty key", () => {
    expect(formatBinding({ key: "" })).toBe("");
  });
});

describe("formatBindings", () => {
  it("renders an unbound command as an empty string", () => {
    // The command table today carries shortcut: "" for PLAYER_PLAYMODE_CYCLE.
    expect(formatBindings([])).toBe("");
  });

  it("renders one binding", () => {
    expect(formatBindings([{ key: "F8" }])).toBe("F8");
  });

  it("joins several slots with a slash, keeping the volume label", () => {
    expect(
      formatBindings([{ key: "ArrowUp" }, { key: "ArrowUp", ctrl: true }]),
    ).toBe("\u2191 / Ctrl+\u2191");
    expect(
      formatBindings([
        { key: "F8" },
        { key: "q", ctrl: true },
        { key: "s", ctrl: true, shift: true },
      ]),
    ).toBe("F8 / Ctrl+Q / Ctrl+Shift+S");
  });
});

describe("sameBinding", () => {
  it("compares structurally, ignoring the order fields were written in", () => {
    const first: KeyBinding = { ctrl: true, key: "s" };
    const second: KeyBinding = { key: "s", ctrl: true };
    expect(sameBinding(first, second)).toBe(true);
    expect(sameBinding({ key: "s" }, { key: "s", ctrl: true })).toBe(false);
    expect(sameBinding({ key: "s" }, { key: "a" })).toBe(false);
    expect(
      sameBinding(
        { key: "s", ctrl: true },
        { key: "s", ctrl: true, alt: true },
      ),
    ).toBe(false);
  });

  it("treats undefined and false as the same 'not held' state", () => {
    // Public shapes use `undefined`; JSON round-trips and hand-written data may
    // produce `false`. Both mean "modifier not held" and must compare equal.
    expect(
      sameBinding({ key: "n", ctrl: undefined }, { key: "n", ctrl: false }),
    ).toBe(true);
    expect(
      sameBinding(
        { key: "n", ctrl: false, shift: false, alt: false },
        { key: "n" },
      ),
    ).toBe(true);
    expect(bindingKeyCount({ key: "n", ctrl: false })).toBe(1);
  });

  it("compares the key in normalised form", () => {
    expect(sameBinding({ key: " " }, { key: "Space" })).toBe(true);
    expect(sameBinding({ key: "N" }, { key: "n" })).toBe(true);
    expect(sameBinding({ key: "=" }, { key: "+" })).toBe(false);
  });
});

describe("exported vocabulary", () => {
  it("exposes the three allowed modifiers", () => {
    expect([...MODIFIER_KEYS]).toEqual(["ctrl", "shift", "alt"]);
  });

  it("lists the word-like keys as named keys", () => {
    for (const key of ["Space", "ArrowRight", "Enter", "Escape", "F8", "Tab"]) {
      expect(NAMED_KEYS).toContain(key);
    }
  });
});
